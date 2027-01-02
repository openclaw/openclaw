import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { useAgentDatabaseDirectories } from "../../state/openclaw-agent-db-lifecycle.test-support.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  applySessionEntryReplacements,
  assignSessionOwner,
  listSessionParticipantsReadOnly,
  loadSessionEntry,
} from "./session-accessor.js";
import {
  readExactSessionEntryRow,
  writeSessionEntry,
} from "./session-accessor.sqlite-entry-store.js";
import type {
  SessionEntryMaintenanceInput,
  SqliteSessionReclamationPlan,
} from "./session-accessor.sqlite-lifecycle-types.js";
import { readSessionMaintenanceAgeQueries } from "./session-accessor.sqlite-maintenance-age-queries.js";
import * as ageFacts from "./session-accessor.sqlite-maintenance-age.js";
import * as candidates from "./session-accessor.sqlite-maintenance-candidates.js";
import { prepareSessionEntryMaintenanceInDatabase } from "./session-accessor.sqlite-maintenance-store.js";
import {
  prepareSessionMaintenanceInWorker,
  reclaimSessionMaintenanceInTransaction,
} from "./session-accessor.sqlite-maintenance-transaction.js";
import { applySessionEntryMaintenance } from "./session-accessor.sqlite-maintenance.js";
import { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import { resolveSessionReclamationDatabaseOptions } from "./session-accessor.sqlite-reclamation.js";
import { commitSessionEntryReplacementsInDatabase } from "./session-accessor.sqlite-replacement-state.js";
import { appendTranscriptEventSync } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { prepareSessionMaintenancePreservation } from "./store-maintenance-preserve.js";
import * as maintenanceRuntime from "./store-maintenance-runtime.js";
import {
  resolveMaintenanceConfigFromInput,
  type ResolvedSessionMaintenanceConfig,
} from "./store-maintenance.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const key = (index: number) => `agent:main:cadence-${index}`;

const tempDirs = useAgentDatabaseDirectories(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createStore(entryCount: number, updatedAt = Date.now()) {
  const storePath = path.join(tempDirs.make("session-maintenance-cadence-"), "agent.sqlite");
  const options = { agentId: "main", path: storePath };
  const database = openOpenClawAgentDatabase(options);
  runOpenClawAgentWriteTransaction((owner) => {
    for (let index = 0; index < entryCount; index += 1) {
      writeSessionEntry(owner, key(index), { sessionId: `cadence-${index}`, updatedAt });
    }
  }, options);
  return { database, options, storePath };
}

it("bounds expired-session SQL per maintenance request and drains the same archived set", async () => {
  const { database, options, storePath } = createStore(500, Date.now() - 90 * DAY_MS);
  const operation = await createPlanningOperation(options, {
    maxAgeEntries: 64,
    maxCapEntries: 64,
    maintenance: resolveMaintenanceConfigFromInput({
      mode: "enforce",
      maxEntries: 1000,
      pruneAfter: "30d",
      preserveRecent: "1d",
    }),
  });
  const statements = trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["sql"],
    () => "sql",
  );
  const preparedCounts: number[] = [];
  const preparedRows: number[] = [];
  const writerCounts: number[] = [];
  const archived: string[] = [];
  try {
    for (let pass = 0; pass < 10; pass += 1) {
      let before = statements.counts.sql;
      const beforeRows = statements.rowCounts.sql;
      const prepared = runSqliteReadSnapshotSync(database.db, () =>
        prepareSessionEntryMaintenanceInDatabase(
          database,
          operation.input,
          () => operation.input.preservation,
        ),
      );
      preparedCounts.push(statements.counts.sql - before);
      preparedRows.push(statements.rowCounts.sql - beforeRows);
      before = statements.counts.sql;
      const plan = runOpenClawAgentWriteTransaction((current) => prepared.apply(current), options);
      writerCounts.push(statements.counts.sql - before);
      expect(plan.archived).toBeLessThanOrEqual(64);
      archived.push(...plan.archivedEntries.map((entry) => entry.sessionKey));
      if (!plan.ageContinuation) {
        break;
      }
      operation.input.ageContinuation = plan.ageContinuation;
    }
    expect(archived.toSorted()).toEqual(
      Array.from({ length: 500 }, (_, index) => key(index)).toSorted(),
    );
    expect(Math.max(...preparedCounts)).toBeLessThanOrEqual(24);
    expect(Math.max(...preparedRows)).toBeLessThanOrEqual(256);
    expect(Math.max(...writerCounts)).toBeLessThanOrEqual(96);
  } finally {
    statements.restore();
  }
  expect(
    Array.from(
      { length: 500 },
      (_, index) => loadSessionEntry({ storePath, sessionKey: key(index) })?.archiveReason,
    ),
  ).toEqual(Array.from({ length: 500 }, () => "age-retention"));
});

it("pins age eligibility across pages and immediately revisits the next due boundary", async () => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const { options, storePath } = createStore(64, now - 2_000);
  runOpenClawAgentWriteTransaction((database) => {
    writeSessionEntry(database, key(64), { sessionId: "cadence-64", updatedAt: now - 999 });
  }, options);
  const operation = await createPlanningOperation(options, {
    maxAgeEntries: 64,
    maxCapEntries: 64,
    maintenance: {
      ...resolveMaintenanceConfigFromInput(),
      pruneAfterMs: 1_000,
      archiveDashboardAfterMs: null,
      preserveRecentMs: null,
      maxEntries: 1_000,
    },
  });
  const pass = () => {
    const result = reclaimSessionMaintenanceInTransaction(operation, {});
    if (result.kind !== "maintenance-plan") {
      throw new Error("Expected an admitted age-retention page");
    }
    return result;
  };
  const first = pass();
  expect(first.value.archived).toBe(64);
  expect(first.value.ageContinuation).toMatchObject({ at: now });
  operation.input.ageContinuation = first.value.ageContinuation;
  vi.setSystemTime(now + 5);
  const last = pass();
  expect(last.value).toMatchObject({ archived: 0, entryRemovals: [] });
  expect(last.value.ageContinuation).toBeUndefined();
  expect(last.nextAt).toBe(now + 2);
  expect(loadSessionEntry({ storePath, sessionKey: key(64) })?.archivedAt).toBeUndefined();

  delete operation.input.ageContinuation;
  const next = pass();
  expect(next.value.archivedEntries).toEqual([{ sessionKey: key(64), sessionId: "cadence-64" }]);
  expect(loadSessionEntry({ storePath, sessionKey: key(64) })?.archiveReason).toBe("age-retention");
});

it("keeps a quiet cron base until its last recorded activity expires", async () => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const { options, storePath } = createStore(0);
  const sessionKey = "agent:main:cron:daily";
  const entry = {
    sessionId: "daily",
    updatedAt: now - 31 * DAY_MS,
    sessionStartedAt: now - 60_000,
    lastActivityAt: now,
  };
  runOpenClawAgentWriteTransaction((database) => {
    writeSessionEntry(database, sessionKey, entry);
  }, options);
  const operation = await createPlanningOperation(options, {
    maintenance: resolveMaintenanceConfigFromInput({ pruneAfter: "30d" }),
  });
  const maintain = () => reclaimSessionMaintenanceInTransaction(operation, {});
  expect(maintain()).toMatchObject({ kind: "maintenance-plan", value: { pruned: 0 } });
  expect(loadSessionEntry({ storePath, sessionKey })).toMatchObject(entry);

  const cutoff = now + 30 * DAY_MS;
  vi.setSystemTime(cutoff);
  expect(maintain()).toMatchObject({ nextAt: cutoff + 1, value: { pruned: 0 } });
  vi.setSystemTime(cutoff + 1);
  expect(maintain()).toMatchObject({
    value: { pruned: 1, entryRemovals: [{ sessionKey, maintenanceReason: "pruned" }] },
  });
});

it("prunes other expired entries without rewriting a wide cron start timestamp", async () => {
  const { database, options } = createStore(0);
  const db = requireNativeSqliteDatabase(database.db);
  const updatedAt = Date.now() - 31 * DAY_MS;
  const retained = "agent:main:cron:wide";
  const expired = "agent:main:cron:expired";
  const start = 9007199254740993n;
  const json = `{"sessionId":"wide","updatedAt":${updatedAt},"sessionStartedAt":${start}}`;
  runOpenClawAgentWriteTransaction((writer) => {
    writeSessionEntry(writer, retained, { sessionId: "wide", updatedAt });
    writeSessionEntry(writer, expired, { sessionId: "expired", updatedAt });
    db.prepare(
      "UPDATE session_nodes SET entry_json = ?, session_started_at = ? WHERE session_key = ?",
    ).run(json, start, retained);
  }, options);
  const operation = await createPlanningOperation(options, {
    maintenance: resolveMaintenanceConfigFromInput({
      pruneAfter: "30d",
      archiveDashboardAfter: false,
      preserveRecent: false,
    }),
  });
  expect(reclaimSessionMaintenanceInTransaction(operation, {})).toMatchObject({
    value: { pruned: 1, entryRemovals: [{ sessionKey: expired }] },
  });
  const row = db.prepare(
    "SELECT entry_json, session_started_at FROM session_nodes WHERE session_key = ?",
  );
  row.setReadBigInts(true);
  expect(row.get(retained)).toEqual({ entry_json: json, session_started_at: start });
});

it.each(["UTF-16le", "UTF-16be"])(
  "rebuilds a spaced cron deadline in a retained %s store",
  (encoding) => {
    const storePath = path.join(tempDirs.make("session-maintenance-cadence-"), "agent.sqlite");
    {
      using seed = new DatabaseSync(storePath);
      seed.exec(
        `PRAGMA encoding = '${encoding}'; CREATE TABLE seed (id INTEGER); DROP TABLE seed;`,
      );
    }
    const options = { agentId: "main", path: storePath };
    const now = Date.now();
    const sessionKey = "agent:main:\u3000cron:daily";
    const maintenance = resolveMaintenanceConfigFromInput({
      pruneAfter: "30d",
      archiveDashboardAfter: false,
    });
    runOpenClawAgentWriteTransaction((database) => {
      const db = requireNativeSqliteDatabase(database.db);
      expect(db.prepare("PRAGMA encoding").get()?.encoding).toBe(encoding);
      writeSessionEntry(database, sessionKey, {
        sessionId: "daily",
        updatedAt: now - 31 * DAY_MS,
        lastActivityAt: now - 30 * DAY_MS,
      });
      expect(
        db
          .prepare("SELECT 1 FROM session_canonical_validation_pending WHERE session_key = ?")
          .get(sessionKey),
      ).toBeUndefined();
      const fact = ageFacts.recordSessionEntryMaintenanceAgeFact(database, maintenance, now);
      expect(fact.next.at).toBe(now + 1);
    }, options);
  },
);

it.each([
  ["agent:main:cron:daily", 30],
  ["agent:main: cron:daily", 30],
  ["agent:main:\tcron:daily", 30],
  ["agent:main:\ufeff\u00a0cron:daily", 30],
  ["agent:main:cron:daily:summary:run:123", 30],
  ["agent:main:cron:daily:run:123", 1],
  ["agent:main:cron:daily:run:123:thread:reply", 1],
  ["agent:main:cron:daily\0:run:123", 1],
  ["agent:main:hook:cron:daily", 1],
] as const)(
  "keeps the same deadline for %j after an insert and a fresh scan",
  (sessionKey, days) => {
    const now = Date.now();
    const { options } = createStore(0);
    const maintenance = resolveMaintenanceConfigFromInput({
      pruneAfter: "30d",
      archiveDashboardAfter: false,
    });
    runOpenClawAgentWriteTransaction((database) => {
      ageFacts.recordSessionEntryMaintenanceAgeFact(database, maintenance, now);
      writeSessionEntry(database, sessionKey, {
        sessionId: "daily",
        updatedAt: now - 29 * DAY_MS,
        sessionStartedAt: now,
      });
      const updated = ageFacts.readSessionEntryMaintenanceAgeFact(database.db, maintenance);
      const scanned = ageFacts.recordSessionEntryMaintenanceAgeFact(database, maintenance, now);
      expect(updated?.next.at).toBe(now + days * DAY_MS + 1);
      expect(scanned.next.at).toBe(updated?.next.at);
    }, options);
  },
);

async function createPlanningOperation(
  options: ReturnType<typeof createStore>["options"],
  input: Partial<SessionEntryMaintenanceInput> = {},
): Promise<Extract<SqliteSessionReclamationPlan, { kind: "maintenance-plan" }>> {
  const preservation = await prepareSessionMaintenancePreservation(options.path);
  onTestFinished(preservation.dispose);
  return {
    kind: "maintenance-plan",
    databaseOptions: resolveSessionReclamationDatabaseOptions(options),
    materializedPlans: [],
    input: {
      maintenance: resolveMaintenanceConfigFromInput(),
      storePath: options.path,
      archiveDirectory: path.join(path.dirname(options.path), "archives"),
      preservation: preservation.capture(),
      ...input,
    },
  };
}

function renameEntry(storePath: string, index: number, label: string) {
  return replaceEntryInDatabase(storePath, index, (entry) => ({ ...entry, label }));
}

async function replaceEntryInDatabase(
  storePath: string,
  index: number,
  update: (entry: SessionEntry) => SessionEntry,
) {
  const preservation = await prepareSessionMaintenancePreservation(storePath);
  try {
    return runOpenClawAgentWriteTransaction(
      (database) => {
        const sessionKey = key(index);
        const row = readExactSessionEntryRow(database, sessionKey);
        if (!row) {
          throw new Error("Missing cadence fixture entry");
        }
        return commitSessionEntryReplacementsInDatabase(
          database,
          {
            expectedRows: new Map([[sessionKey, row]]),
            labelOwnerKeys: [],
            validationKeys: [sessionKey],
            replacements: [{ sessionKey, entry: update(row.entry) }],
            maintenance: {
              archiveDirectory: path.join(path.dirname(storePath), "archives"),
              maintenance: maintenanceRuntime.resolveMaintenanceConfig(),
              preservation: preservation.capture(),
              storePath,
            },
          },
          () => {},
        );
      },
      { agentId: "main", path: storePath },
    );
  } finally {
    preservation.dispose();
  }
}

function writeMetadata(storePath: string, kind: "participant" | "owner", sequence: number) {
  const scope = { storePath, sessionKey: key(0) };
  return kind === "participant"
    ? recordSessionParticipant(scope, {
        identity: { type: "agent", id: "worker" },
        promptedAt: sequence,
        sessionAgentId: "main",
      })
    : assignSessionOwner(scope, {
        owner: { type: "agent", id: `worker-${sequence}` },
        assignedBy: { type: "agent", id: "main" },
        assignedAt: sequence,
      });
}

it.each(["participant", "owner"] as const)(
  "retains maintenance age facts across %s metadata writes",
  async (kind) => {
    const { database, storePath } = createStore(24);
    writeMetadata(storePath, kind, 0);
    const factReads = vi.spyOn(ageFacts, "recordSessionEntryMaintenanceAgeFact");
    const queries = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["after", "namespaces", "pending", "unexpected"],
      (sql) => {
        if (!sql.includes('"session_started_at"') || !sql.includes('from "session_nodes"')) {
          return null;
        }
        if (sql.includes('"age_namespaces"')) {
          return "namespaces";
        }
        if (sql.includes('"session_canonical_validation_pending"')) {
          return "pending";
        }
        return sql.includes('"updated_at" > ?') ? "after" : "unexpected";
      },
    );
    const expectedProbes = { after: 1, namespaces: 2, pending: 0, unexpected: 0 };
    const expectedRows = { after: 1, namespaces: 0, pending: 0, unexpected: 0 };
    try {
      await renameEntry(storePath, 0, "warm age facts");
      expect(factReads).toHaveBeenCalledTimes(1);
      expect(queries.counts).toEqual(expectedProbes);
      expect(queries.rowCounts).toEqual(expectedRows);
      for (let sequence = 1; sequence <= 3; sequence += 1) {
        writeMetadata(storePath, kind, sequence);
        await renameEntry(storePath, 0, `renamed-${sequence}`);
      }
      expect(loadSessionEntry({ storePath, sessionKey: key(0) })).toMatchObject({
        label: "renamed-3",
      });
      if (kind === "participant") {
        expect(listSessionParticipantsReadOnly({ agentId: "main", storePath }).get(key(0))).toEqual(
          [
            {
              identity: { type: "agent", id: "worker" },
              contributionCount: 4,
              firstPromptedAt: 0,
              lastPromptedAt: 3,
            },
          ],
        );
      } else {
        expect(loadSessionEntry({ storePath, sessionKey: key(0) })?.owner).toEqual({
          actor: { type: "agent", id: "worker-3" },
          assignedBy: { type: "agent", id: "main" },
          assignedAt: 3,
        });
      }
      expect(factReads).toHaveBeenCalledTimes(1);
      expect(queries.counts).toEqual(expectedProbes);
      expect(queries.rowCounts).toEqual(expectedRows);
    } finally {
      queries.restore();
    }
  },
);

it("reports a maintenance deadline without an unused revision snapshot", () => {
  const now = Date.now();
  const { database, options } = createStore(1, now);
  const maintenance: ResolvedSessionMaintenanceConfig = {
    ...resolveMaintenanceConfigFromInput(),
    mode: "enforce",
    pruneAfterMs: DAY_MS,
    archiveDashboardAfterMs: null,
    preserveRecentMs: null,
  };
  runOpenClawAgentWriteTransaction(
    (current) => ageFacts.recordSessionEntryMaintenanceAgeFact(current, maintenance, now),
    options,
  );
  const reads = trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["revision"],
    (sql) => (/^PRAGMA data_version\b/i.test(sql) ? "revision" : null),
  );
  let admittedReads = 0;
  try {
    const result = reclaimSessionMaintenanceInTransaction(
      {
        kind: "maintenance-age",
        databaseOptions: resolveSessionReclamationDatabaseOptions(options),
        materializedPlans: [],
        maintenance,
      },
      {
        beforeMutation() {
          admittedReads = reads.counts.revision;
        },
      },
    );
    expect(result).toMatchObject({
      kind: "maintenance-age",
      nextAt: now + ageFacts.SESSION_ENTRY_MAINTENANCE_INTERVAL_MS,
    });
    expect(reads.counts.revision - admittedReads).toBe(0);
  } finally {
    reads.restore();
  }
});

it.each([
  [null, null],
  [0, null],
  [null, 7 * DAY_MS],
  [0, 7 * DAY_MS],
])(
  "skips disabled dashboard expiry scans (%s) with recent protection %s",
  (dashboardAge, recentAge) => {
    const now = Date.now();
    const { database, options } = createStore(1, now - 2 * DAY_MS);
    runOpenClawAgentWriteTransaction((current) => {
      writeSessionEntry(current, "agent:main:dashboard:disabled", {
        sessionId: "disabled-dashboard",
        updatedAt: now - 3 * DAY_MS,
        lastActivityAt: now - DAY_MS,
      });
    }, options);
    const maintenance: ResolvedSessionMaintenanceConfig = {
      ...resolveMaintenanceConfigFromInput(),
      pruneAfterMs: 0,
      archiveDashboardAfterMs: dashboardAge,
      preserveRecentMs: recentAge,
    };
    const queries = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["dashboard", "activity"],
      (sql) =>
        /\bage_namespaces\b/.test(sql) ? "dashboard" : /\bage_rows\b/.test(sql) ? "activity" : null,
    );
    try {
      const fact = runOpenClawAgentWriteTransaction(
        (current) => ageFacts.recordSessionEntryMaintenanceAgeFact(current, maintenance, now),
        options,
      );
      expect(fact.next.at).toBe(recentAge == null ? Infinity : now + 5 * DAY_MS + 1);
      expect(queries.counts).toEqual({ dashboard: 0, activity: recentAge == null ? 0 : 1 });
    } finally {
      queries.restore();
    }
  },
);

it.each([
  { scenario: "a write crosses the cap", count: 2, maxEntries: 2, force: false },
  {
    scenario: "forced maintenance bypasses ordinary-write slack",
    count: 51,
    maxEntries: 50,
    force: true,
  },
])("enforces the cap when $scenario", async ({ count, maxEntries, force }) => {
  const { options, storePath } = createStore(count);
  const maintenanceConfig = { ...resolveMaintenanceConfigFromInput(), maxEntries };
  const preservation = await prepareSessionMaintenancePreservation(storePath);
  onTestFinished(preservation.dispose);
  const maintain = (trigger = false) =>
    runOpenClawAgentWriteTransaction((database) => {
      if (trigger && !force) {
        writeSessionEntry(database, key(2), { sessionId: "cadence-2", updatedAt: Date.now() });
      }
      return applySessionEntryMaintenance(database, {
        preservation: preservation.capture,
        archiveDirectory: path.join(path.dirname(storePath), "archives"),
        maintenanceConfig,
        forceMaintenance: trigger && force,
        storePath,
      });
    }, options);
  expect(maintain().archived).toBe(0);
  const ageReads = vi.spyOn(candidates, "readSessionMaintenanceAgeCandidates");
  expect(maintain(true)).toMatchObject({ archived: 1, capped: 1 });
  if (!force) {
    expect(ageReads).toHaveBeenCalledTimes(1);
    const entries = [0, 1, 2].map((index) =>
      loadSessionEntry({ storePath, sessionKey: key(index) }),
    );
    expect(entries.every((entry) => entry !== undefined)).toBe(true);
    expect(entries.filter((entry) => entry?.archivedAt !== undefined)).toEqual([
      expect.objectContaining({ archiveReason: "active-session-cap" }),
    ]);
  }
});

it.each(["foreign backdate", "managed backdate", "shorter age policy"] as const)(
  "reconsiders retention after a %s",
  async (mutation) => {
    const now = Date.now();
    if (mutation === "foreign backdate") {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
    }
    const { database, storePath } = createStore(
      2,
      mutation === "shorter age policy" ? now - 2 * DAY_MS : now,
    );
    await renameEntry(storePath, 0, "warm age facts");
    if (mutation === "managed backdate") {
      await applySessionEntryReplacements({
        storePath,
        sessionKeys: [key(1)],
        skipMaintenance: false,
        update: (entries) => ({
          result: undefined,
          replacements: entries.map(({ entry, sessionKey }) => ({
            sessionKey,
            entry: { ...entry, updatedAt: Date.now() - 31 * DAY_MS },
          })),
        }),
      });
    } else {
      if (mutation === "foreign backdate") {
        const writer = new DatabaseSync(database.path);
        const updatedAt = now - 31 * DAY_MS;
        try {
          writer
            .prepare(
              "UPDATE session_nodes SET entry_json = json_set(entry_json, '$.updatedAt', ?), updated_at = ? WHERE session_key = ?",
            )
            .run(updatedAt, updatedAt, key(1));
        } finally {
          writer.close();
        }
        vi.setSystemTime(now + 30 * 60 * 1_000 + 1);
      } else {
        expect(loadSessionEntry({ storePath, sessionKey: key(1) })?.archivedAt).toBeUndefined();
        vi.spyOn(maintenanceRuntime, "resolveMaintenanceConfig").mockReturnValue({
          ...resolveMaintenanceConfigFromInput(),
          pruneAfterMs: DAY_MS,
          archiveDashboardAfterMs: null,
        });
      }
      await renameEntry(storePath, 0, "reconsider after invalidation");
    }
    expect(loadSessionEntry({ storePath, sessionKey: key(1) })).toMatchObject({
      archiveReason: "age-retention",
    });
  },
);

it("keeps an age boundary due when it passes between planning and recording the fact", async () => {
  const now = Date.now();
  const { storePath } = createStore(1, now);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.spyOn(maintenanceRuntime, "resolveMaintenanceConfig").mockReturnValue({
    ...resolveMaintenanceConfigFromInput(),
    pruneAfterMs: 1_000,
    archiveDashboardAfterMs: null,
    preserveRecentMs: null,
  });
  const record = ageFacts.recordSessionEntryMaintenanceAgeFact;
  vi.spyOn(ageFacts, "recordSessionEntryMaintenanceAgeFact").mockImplementationOnce((...args) => {
    vi.setSystemTime(now + 1_001);
    return record(...args);
  });
  await renameEntry(storePath, 0, "boundary passed during planning");
  expect(loadSessionEntry({ storePath, sessionKey: key(0) })?.archivedAt).toBeUndefined();
  await renameEntry(storePath, 0, "reconsider the elapsed boundary");
  expect(loadSessionEntry({ storePath, sessionKey: key(0) })).toMatchObject({
    archiveReason: "age-retention",
  });
});

it("does not retain an age fact from a rolled-back archive", async () => {
  const { options, storePath } = createStore(1, Date.now() - 31 * DAY_MS);
  const preservation = await prepareSessionMaintenancePreservation(storePath);
  onTestFinished(preservation.dispose);
  const maintain = (database: ReturnType<typeof openOpenClawAgentDatabase>) =>
    applySessionEntryMaintenance(database, {
      preservation: preservation.capture,
      archiveDirectory: path.join(path.dirname(storePath), "archives"),
      maintenanceConfig: resolveMaintenanceConfigFromInput(),
      storePath,
    });
  expect(() =>
    runOpenClawAgentWriteTransaction((database) => {
      expect(maintain(database).archived).toBe(1);
      expect(maintain(database).archived).toBe(0);
      throw new Error("roll back archive");
    }, options),
  ).toThrow("roll back archive");
  expect(loadSessionEntry({ storePath, sessionKey: key(0) })?.archivedAt).toBeUndefined();
  expect(runOpenClawAgentWriteTransaction(maintain, options).archived).toBe(1);
  expect(loadSessionEntry({ storePath, sessionKey: key(0) })).toMatchObject({
    archiveReason: "age-retention",
  });
});

it("reconsiders a session unarchived without changing its timestamp", async () => {
  const { storePath } = createStore(1, Date.now() - 31 * DAY_MS);
  await renameEntry(storePath, 0, "archive old session");
  await renameEntry(storePath, 0, "warm archived-only facts");
  const archivedEntry = loadSessionEntry({ storePath, sessionKey: key(0) });
  expect(archivedEntry?.archivedAt).toEqual(expect.any(Number));
  const ageReads = vi.spyOn(candidates, "readSessionMaintenanceAgeCandidates");
  await replaceEntryInDatabase(storePath, 0, (entry) => ({
    ...entry,
    archivedAt: undefined,
    archiveReason: undefined,
  }));
  expect(ageReads).toHaveBeenCalledTimes(1);
  expect(loadSessionEntry({ storePath, sessionKey: key(0) })).toMatchObject({
    updatedAt: archivedEntry?.updatedAt,
    archivedAt: expect.any(Number),
    archiveReason: "age-retention",
  });
});

it.each([
  "shared dashboards",
  "pending dashboard alias",
  "pending namespace prefixes",
  "recent activity",
  "expired recent activity",
  "disabled ages",
] as const)("keeps exact next maintenance deadlines for %s", (scenario) => {
  const { options } = createStore(0);
  const now = Date.now();
  const maintenance: ResolvedSessionMaintenanceConfig = {
    ...resolveMaintenanceConfigFromInput(),
    pruneAfterMs: 30 * DAY_MS,
    archiveDashboardAfterMs: null,
    preserveRecentMs: null,
  };
  const result = runOpenClawAgentWriteTransaction((database) => {
    writeSessionEntry(database, "agent:main:main", {
      sessionId: "protected-primary",
      updatedAt: now - 100 * DAY_MS,
    });
    if (scenario === "shared dashboards") {
      maintenance.archiveDashboardAfterMs = 7 * DAY_MS;
      writeSessionEntry(database, "agent:main:dashboard:first", {
        sessionId: "first-dashboard",
        updatedAt: now - 8 * DAY_MS,
        lastActivityAt: now,
      });
      writeSessionEntry(database, "agent:zeta:dashboard:second", {
        sessionId: "second-dashboard",
        updatedAt: now - 8 * DAY_MS,
        lastInteractionAt: now - DAY_MS,
      });
    } else if (scenario === "pending dashboard alias") {
      maintenance.archiveDashboardAfterMs = 7 * DAY_MS;
      writeSessionEntry(
        database,
        "AGENT:MAIN:DASHBOARD:ALIAS",
        { sessionId: "pending-dashboard", updatedAt: now - 8 * DAY_MS, lastActivityAt: now },
        { allowStoredAliases: true, canonicalPreviousEntry: null },
      );
    } else if (scenario === "pending namespace prefixes") {
      maintenance.archiveDashboardAfterMs = 7 * DAY_MS;
      writeSessionEntry(database, "agent:main:dashboard:certified", {
        sessionId: "certified-dashboard",
        updatedAt: now - 8 * DAY_MS,
        lastActivityAt: now,
      });
      for (const [index, storedKey] of ["agent:", "agent:foo"].entries()) {
        writeSessionEntry(
          database,
          storedKey,
          {
            sessionId: `pending-prefix-${index}`,
            updatedAt: now,
          },
          { allowStoredAliases: true, canonicalPreviousEntry: null },
        );
      }
    } else if (scenario === "recent activity") {
      maintenance.pruneAfterMs = 60 * DAY_MS;
      maintenance.preserveRecentMs = 7 * DAY_MS;
      const fields = [
        "updatedAt",
        "lastActivityAt",
        "lastInteractionAt",
        "sessionStartedAt",
      ] as const;
      for (const [index, field] of fields.entries()) {
        writeSessionEntry(database, key(index), {
          sessionId: `activity-${index}`,
          updatedAt: now - 31 * DAY_MS,
          [field]: now - index * DAY_MS,
        });
      }
    } else {
      maintenance.preserveRecentMs = scenario === "expired recent activity" ? 7 * DAY_MS : null;
      maintenance.pruneAfterMs = scenario === "disabled ages" ? 0 : 30 * DAY_MS;
      writeSessionEntry(database, key(0), {
        sessionId: "ordinary",
        updatedAt: now - 8 * DAY_MS,
      });
    }
    ageFacts.recordSessionEntryMaintenanceAgeFact(database, maintenance, now);
    return {
      nextAgeAt: ageFacts.readSessionEntryMaintenanceAgeFact(database.db, maintenance)?.next.at,
      nextMaintenanceAt: ageFacts.readSessionEntryMaintenanceNextAgeAt(database, maintenance),
    };
  }, options);
  const expected = {
    "shared dashboards": now + 6 * DAY_MS + 1,
    "pending dashboard alias": now + 7 * DAY_MS + 1,
    "pending namespace prefixes": now + 7 * DAY_MS + 1,
    "recent activity": now + 4 * DAY_MS + 1,
    "expired recent activity": now + 22 * DAY_MS + 1,
    "disabled ages": Infinity,
  };
  expect(result.nextAgeAt).toBe(expected[scenario]);
  expect(result.nextMaintenanceAt).toBe(
    Math.min(expected[scenario], now + ageFacts.SESSION_ENTRY_MAINTENANCE_INTERVAL_MS),
  );
});

it.each(["dashboard", "recent"] as const)(
  "bounds %s activity reads without changing exact deadlines or protected entries",
  (kind) => {
    const { options } = createStore(0);
    const now = Date.now();
    const maximum = now - 5 * DAY_MS;
    const maintenance: ResolvedSessionMaintenanceConfig = {
      ...resolveMaintenanceConfigFromInput(),
      pruneAfterMs: 30 * DAY_MS,
      archiveDashboardAfterMs: kind === "dashboard" ? 7 * DAY_MS : null,
      preserveRecentMs: kind === "recent" ? 7 * DAY_MS : null,
    };
    runOpenClawAgentWriteTransaction((database) => {
      const write = (sessionKey: string, entry: Partial<SessionEntry> = {}, alias = false) =>
        writeSessionEntry(
          database,
          sessionKey,
          { sessionId: sessionKey, updatedAt: now - 8 * DAY_MS, ...entry },
          alias ? { allowStoredAliases: true, canonicalPreviousEntry: null } : undefined,
        );
      write("agent:main:main", { updatedAt: now - 100 * DAY_MS });
      write(key(0), { updatedAt: now - 28 * DAY_MS });
      write("agent:zeta:dashboard:activity", { lastActivityAt: now - 6 * DAY_MS });
      write("agent:main:dashboard:started", { sessionStartedAt: now - 6 * DAY_MS + 1 });
      write("AGENT:MAIN:DASHBOARD:ALIAS", { lastInteractionAt: now - 6 * DAY_MS - 1 }, true);
      const protectedKey = "agent:main:dashboard:protected:thread:t1";
      write(protectedKey, {
        updatedAt: now - 9 * DAY_MS,
        lastActivityAt: now - 7 * DAY_MS + 1,
      });
      for (const [name, delta] of [
        ["before", -1],
        ["equal", 0],
        ["after", 1],
      ] as const) {
        write(`agent:main:dashboard:${name}`, { updatedAt: maximum + delta });
      }
      write("AGENT:MAIN:DASHBOARD:EQUAL", { updatedAt: maximum }, true);
      write("agent:main:dashboard:archived", { archivedAt: now });
      const queries = readSessionMaintenanceAgeQueries(database.db);
      const rows = Array.from(
        kind === "dashboard" ? queries.dashboard.before(maximum) : queries.activityBefore(maximum),
      );
      const expected = [
        "agent:zeta:dashboard:activity",
        "agent:main:dashboard:started",
        "AGENT:MAIN:DASHBOARD:ALIAS",
        protectedKey,
        "agent:main:dashboard:before",
        ...(kind === "recent" ? ["agent:main:main", key(0)] : []),
      ];
      expect(rows.map((row) => row.session_key).toSorted()).toEqual(expected.toSorted());
      if (kind === "recent") {
        expect(
          rows.filter((row) => row.updated_at === now - 8 * DAY_MS).map((row) => row.session_key),
        ).toEqual([
          "agent:zeta:dashboard:activity",
          "agent:main:dashboard:started",
          "AGENT:MAIN:DASHBOARD:ALIAS",
        ]);
      }
      expect(
        ageFacts.recordSessionEntryMaintenanceAgeFact(database, maintenance, now).next.at,
      ).toBe(now + DAY_MS);
      expect(readExactSessionEntryRow(database, protectedKey)?.entry.archivedAt).toBeUndefined();
    }, options);
  },
);

it.each([0, Number.MAX_SAFE_INTEGER])(
  "retains activity deadlines when prune age %s cannot supply an exact SQL bound",
  (pruneAfterMs) => {
    const { options } = createStore(0);
    const now = Date.now();
    const maintenance: ResolvedSessionMaintenanceConfig = {
      ...resolveMaintenanceConfigFromInput(),
      pruneAfterMs,
      archiveDashboardAfterMs: 7 * DAY_MS,
      preserveRecentMs: 7 * DAY_MS,
    };
    runOpenClawAgentWriteTransaction((database) => {
      writeSessionEntry(database, "agent:zeta:dashboard:active", {
        sessionId: "active-dashboard",
        updatedAt: now - 8 * DAY_MS,
        lastActivityAt: now - 6 * DAY_MS,
      });
      writeSessionEntry(database, key(0), {
        sessionId: "recent-ordinary",
        updatedAt: now - 8 * DAY_MS,
        lastActivityAt: now - 6 * DAY_MS - 1,
      });
      expect(
        ageFacts.recordSessionEntryMaintenanceAgeFact(database, maintenance, now).next.at,
      ).toBe(now + DAY_MS);
    }, options);
  },
);

it.each([
  "local entry",
  "foreign entry",
  "transcript append",
  "protected parent",
  "active ancestor",
  "provider",
  "work-id",
  "lifecycle-id",
] as const)(
  "discards a prepared maintenance snapshot after %s changes its admission",
  async (mutation) => {
    const entryChanged = mutation === "local entry" || mutation === "foreign entry";
    const candidateChanged = mutation === "transcript append" || mutation === "protected parent";
    const { database, options, storePath } = createStore(
      entryChanged ? 1 : 2,
      Date.now() - 31 * DAY_MS,
    );
    const childKey = key(1);
    if (!entryChanged) {
      writeSessionEntry(database, childKey, {
        sessionId: "cadence-1",
        updatedAt: Date.now(),
        ...(candidateChanged ? {} : { parentSessionKey: key(0) }),
      });
    }
    const operation = await createPlanningOperation(
      options,
      entryChanged
        ? {}
        : candidateChanged
          ? { activeSessionKeys: [childKey] }
          : { preservation: { providerKeys: [], workIdentities: [], lifecycleIdentities: [] } },
    );
    const prepared = prepareSessionMaintenanceInWorker(operation);
    const writer = mutation === "foreign entry" ? new DatabaseSync(database.path) : undefined;
    try {
      if (entryChanged) {
        expect(database.db.isTransaction).toBe(false);
      }
      if (writer) {
        writer
          .prepare(
            "UPDATE session_nodes SET entry_json = json_set(entry_json, '$.label', 'newer') WHERE session_key = ?",
          )
          .run(key(0));
        writer
          .prepare("UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ?")
          .run(key(0));
      } else if (mutation === "local entry") {
        writeSessionEntry(database, key(0), {
          sessionId: "cadence-0",
          updatedAt: Date.now() - 31 * DAY_MS,
          label: "newer",
        });
      } else if (mutation === "transcript append") {
        expect(
          appendTranscriptEventSync(
            { storePath, sessionKey: key(0), sessionId: "cadence-0" },
            { type: "custom", id: "concurrent-event", data: { synthetic: true } },
          ).ok,
        ).toBe(true);
      } else if (mutation === "protected parent") {
        writeSessionEntry(database, childKey, {
          sessionId: "cadence-1",
          updatedAt: Date.now(),
          parentSessionKey: key(0),
        });
      } else {
        operation.input.activeSessionKeys = mutation === "active ancestor" ? [childKey] : [];
        operation.input.preservation = {
          providerKeys: mutation === "provider" ? [key(0)] : [],
          workIdentities: mutation === "work-id" ? ["cadence-0"] : [],
          lifecycleIdentities: mutation === "lifecycle-id" ? ["cadence-0"] : [],
        };
      }
      expect(reclaimSessionMaintenanceInTransaction(operation, {}, prepared)).toEqual({
        kind: "maintenance-plan-stale",
      });
      if (entryChanged) {
        expect(loadSessionEntry({ storePath, sessionKey: key(0) })?.label).toBe("newer");
      }
      expect(loadSessionEntry({ storePath, sessionKey: key(0) })?.archivedAt).toBeUndefined();
    } finally {
      prepared.release();
      writer?.close();
    }
    if (entryChanged) {
      const fresh = prepareSessionMaintenanceInWorker(operation);
      try {
        expect(reclaimSessionMaintenanceInTransaction(operation, {}, fresh)).toMatchObject({
          kind: "maintenance-plan",
          value: { archived: 1 },
        });
        expect(loadSessionEntry({ storePath, sessionKey: key(0) })).toMatchObject({
          label: "newer",
          archiveReason: "age-retention",
        });
      } finally {
        fresh.release();
      }
    }
  },
);

it("commits a prepared plan after an unrelated foreign write", async () => {
  const { database, options } = createStore(1, Date.now() - 31 * DAY_MS);
  const operation = await createPlanningOperation(options);
  const prepared = prepareSessionMaintenanceInWorker(operation);
  const writer = new DatabaseSync(database.path);
  try {
    writer.exec("CREATE TABLE maintenance_unrelated_noise (value INTEGER)");
    expect(reclaimSessionMaintenanceInTransaction(operation, {}, prepared)).toMatchObject({
      kind: "maintenance-plan",
      value: { archived: 1 },
    });
  } finally {
    prepared.release();
    writer.close();
  }
});
