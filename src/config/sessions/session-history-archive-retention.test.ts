import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Compilable } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { ensureSessionTranscriptArchiveSchema } from "../../state/openclaw-agent-session-transcript-archive-schema.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { prunePublishedSessionArchivesByRetention } from "./session-accessor.sqlite-archive-store.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import * as pageReclamation from "./session-accessor.sqlite-page-reclamation.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptArchiveDirectory,
  runExclusiveSqliteSessionWrite,
} from "./session-accessor.sqlite-scope.js";
import {
  ARCHIVE_RETENTION_BATCH_SIZE,
  type PublishedSessionTranscriptArchive,
  type SessionArchivePruningOperations,
} from "./session-history-archive-pruning.types.js";
import { readSessionArchivePruningInDatabase } from "./session-history-archive-pruning.worker.js";

const deletionFault = useSqliteWorkerFault([
  {
    name: "refuse_late_archive_retention",
    match: /^delete from session_transcript_archives\b/u,
    sql: `CREATE TEMP TRIGGER refuse_late_archive_retention
      BEFORE DELETE ON main.session_transcript_archives
      WHEN OLD.session_id LIKE 'rollback-%' AND
        (SELECT count(*) FROM main.session_transcript_archives
         WHERE session_id LIKE 'rollback-%') = 1
      BEGIN SELECT RAISE(ABORT, 'synthetic late archive retention failure'); END;`,
  },
]);

let state: OpenClawTestState;
let database: OpenClawAgentDatabase;
let directory: string;
const options = () => ({ agentId: "main", path: database.path, env: state.env });
const db = () => getSessionKysely(database.db);
const rows = <T>(query: Compilable<T>) => executeSqliteQuerySync(database.db, query).rows;
const archiveRows = () =>
  rows(db().selectFrom("session_transcript_archives").selectAll().orderBy("session_id"));
const retainedIds = () =>
  rows(
    db().selectFrom("session_transcript_archives").select("session_id").orderBy("session_id"),
  ).map((row) => row.session_id);
const scope = (sessionKey: string) => ({
  agentId: "main",
  storePath: database.path,
  env: state.env,
  sessionKey,
});
const prune = (assertCurrent?: () => void) =>
  prunePublishedSessionArchivesByRetention({
    assertCurrent,
    scope: options(),
    nowMs: 100,
    rules: [{ reason: "deleted", olderThanMs: 10 }],
  });

beforeAll(async () => {
  state = await createOpenClawTestState({
    prefix: "archive-retention-",
    scenario: "minimal",
    layout: "state-only",
  });
  database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
  ensureSessionTranscriptArchiveSchema(database.db);
  directory = resolveSqliteTranscriptArchiveDirectory(options());
  fs.mkdirSync(directory, { recursive: true });
});

beforeEach(() => {
  database = openOpenClawAgentDatabase(options());
  rows(db().deleteFrom("session_transcript_archives"));
  rows(db().deleteFrom("session_nodes"));
  for (const name of fs.readdirSync(directory)) {
    if (name.endsWith(".retention-test")) {
      fs.unlinkSync(path.join(directory, name));
    }
  }
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => state.cleanup());

type Archive = Omit<PublishedSessionTranscriptArchive, "published_at"> & {
  published_at: number | null;
};
function updateArchive(sessionId: string, patch: Partial<Archive>) {
  rows(
    db().updateTable("session_transcript_archives").set(patch).where("session_id", "=", sessionId),
  );
}
function seed(sessionId: string, overrides: Partial<Archive> = {}) {
  const row = {
    session_id: sessionId,
    session_key: `agent:main:${sessionId}`,
    generation: "retained-generation",
    archive_name: `${sessionId}.retention-test`,
    archive_sha256: createHash("sha256").update("synthetic history").digest("hex"),
    encoding: "identity",
    reason: "deleted",
    created_at: 1,
    published_at: 1,
    ...overrides,
  };
  rows(
    db()
      .insertInto("session_transcript_archives")
      .values({ ...row, archive_blob: Buffer.from("synthetic history") }),
  );
  return row;
}

function interceptArchives(
  wrap: (archives: SessionArchivePruningOperations) => Partial<SessionArchivePruningOperations>,
) {
  const withPages = pageReclamation.withSqliteSessionPageReclamation;
  vi.spyOn(pageReclamation, "withSqliteSessionPageReclamation").mockImplementation(
    <T>(...args: Parameters<typeof withPages<T>>) => {
      const [input, run, assertCallerCurrent] = args;
      return withPages(
        input,
        (reclaim, assertCurrent, prepared, archives) =>
          run(reclaim, assertCurrent, prepared, { ...archives, ...wrap(archives) }),
        assertCallerCurrent,
        args[3],
      );
    },
  );
}

it("preserves reason, age, path, and file retention rules", async () => {
  seed("expired");
  seed("boundary", { created_at: 90 });
  seed("reset", { reason: "reset" });
  seed("outside", { archive_name: ".." });
  const present = seed("present");
  fs.writeFileSync(path.join(directory, present.archive_name), "retained");
  seed("pending", { published_at: null });
  expect(await prune()).toBe(2);
  expect(retainedIds()).toEqual(["boundary", "outside", "pending", "reset"]);
  expect(fs.existsSync(path.join(directory, present.archive_name))).toBe(false);
});

it("drains eligible pages and continues past retained prefixes", async () => {
  for (let index = 257; index >= 0; index -= 1) {
    seed(`bounded-${String(index).padStart(3, "0")}`, { created_at: -1 });
  }
  for (let index = 0; index < 300; index += 1) {
    const retained = seed(`retained-${String(index).padStart(3, "0")}`, {
      created_at: index,
      reason: "reset",
    });
    fs.writeFileSync(path.join(directory, retained.archive_name), "retained");
  }
  for (let index = 0; index < 20; index += 1) {
    seed(`expired-${String(index).padStart(3, "0")}`, { created_at: 300 + index });
  }

  expect(
    await prunePublishedSessionArchivesByRetention({
      scope: options(),
      nowMs: 1000,
      rules: [{ reason: "deleted", olderThanMs: 10 }],
    }),
  ).toBe(278);
  expect(retainedIds()).toHaveLength(300);
  expect(retainedIds().every((id) => id.startsWith("retained-"))).toBe(true);
});

it.each(["database", "file"])(
  "retains recovery blobs after a late %s deletion failure and permits retry",
  async (failure) => {
    seed("prime-retention-owner");
    expect(await prune()).toBe(1);
    for (let index = 0; index < 16; index++) {
      seed(`rollback-${String(index).padStart(3, "0")}`);
    }
    seed("retained-reset", { reason: "reset" });
    const before = archiveRows();
    const blockedPath = path.join(directory, "rollback-015.retention-test");
    if (failure === "database") {
      deletionFault.enable();
    } else {
      fs.mkdirSync(blockedPath);
    }
    try {
      await expect(prune()).rejects.toThrow(
        failure === "database" ? "synthetic late archive retention failure" : /EISDIR|EPERM/,
      );
      database = openOpenClawAgentDatabase(options());
      expect(archiveRows()).toEqual(before);
    } finally {
      deletionFault.disable();
      if (failure === "file") {
        fs.rmdirSync(blockedPath);
      }
    }

    expect(await prune()).toBe(16);
    expect(archiveRows()).toEqual(before.filter((row) => row.session_id === "retained-reset"));
  },
);

it("admits foreground writes during retention selection and between deletion batches", async ({
  signal,
}) => {
  for (let index = 0; index < 17; index++) {
    seed(`batch-${String(index).padStart(3, "0")}`);
  }
  const entered = createDeferred();
  const release = createDeferred();
  const target = scope("agent:main:retention-owner");
  replaceSessionEntrySync(target, { sessionId: "live-generation", updatedAt: Date.now() });
  const writeForeground = (previousSessionId?: string) =>
    runExclusiveSqliteSessionWrite(
      options(),
      async () =>
        replaceSessionEntrySync(target, {
          sessionId: "live-generation",
          updatedAt: Date.now(),
          label: previousSessionId ?? "selection write",
          ...(previousSessionId ? { previousSessionId } : {}),
        }),
      "session-entry.patch",
    );
  let selectionWrite: Promise<unknown> | undefined;
  let foreground: Promise<unknown> | undefined;
  interceptArchives((archives) => ({
    readRetentionCandidates: async () => {
      entered.resolve();
      await release.promise;
      return archives.readRetentionCandidates();
    },
    pruneRetention: async (retention) => {
      const removed = await archives.pruneRetention(retention);
      // Queue while the first batch still owns the writer.
      foreground ??= writeForeground("batch-016");
      return removed;
    },
  }));
  const work = prune();
  try {
    await withinTest(
      awaitGateBeforeSettlement(entered.promise, work, "retention never reached selection"),
      signal,
    );
    selectionWrite = writeForeground();
    await withinTest(selectionWrite, signal);
    release.resolve();
    expect(await withinTest(work, signal)).toBe(16);
    await foreground;
    expect(retainedIds()).toEqual(["batch-016"]);
  } finally {
    release.resolve();
    await Promise.allSettled([work, foreground, selectionWrite]);
  }
});

it.each(["changed", "revoked", "rejected", "policy"])(
  "rechecks a delayed retention delete when candidates are %s",
  async (outcome) => {
    const candidates =
      outcome === "changed"
        ? ["created", "file", "generation", "name", "publication", "reference"]
        : ["candidate"];
    const candidatesBefore = candidates.map((sessionId) => seed(sessionId));
    seed("unaffected");
    replaceSessionEntrySync(scope("agent:main:owner"), {
      sessionId: "live-generation",
      updatedAt: 1,
    });
    const entered = createDeferred();
    const release = createDeferred();
    interceptArchives((archives) => ({
      pruneRetention: async (retention) => {
        entered.resolve();
        await release.promise;
        if (outcome === "rejected") {
          throw new Error("injected retention rejection");
        }
        return archives.pruneRetention(retention);
      },
    }));
    let policyCurrent = true;
    const work = prune(() => {
      if (!policyCurrent) {
        throw new Error("retention policy changed");
      }
    });
    try {
      await awaitGateBeforeSettlement(entered.promise, work, "retention never reached deletion");
      expect(retainedIds()).toEqual([...candidates, "unaffected"]);
      if (outcome === "revoked") {
        closeOpenClawAgentDatabaseByPath(database.path);
      } else if (outcome === "policy") {
        policyCurrent = false;
      } else if (outcome === "changed") {
        updateArchive("created", { created_at: 99 });
        const file = candidatesBefore.find((row) => row.session_id === "file")!;
        fs.writeFileSync(path.join(directory, file.archive_name), "republished");
        updateArchive("file", {
          archive_sha256: createHash("sha256").update("republished").digest("hex"),
        });
        for (const [id, patch] of [
          ["generation", { generation: "replacement-generation" }],
          ["name", { archive_name: "replacement.retention-test" }],
          ["publication", { published_at: null }],
        ] as const) {
          updateArchive(id, patch);
        }
        rows(db().updateTable("session_nodes").set({ current_session_id: "reference" }));
      }
      release.resolve();
      if (outcome !== "changed") {
        await expect(work).rejects.toThrow(
          /revoked|closed|injected retention rejection|retention policy changed/,
        );
        if (outcome === "revoked") {
          await closeOpenClawAgentDatabaseByPathAsync(database.path);
        }
        database = openOpenClawAgentDatabase(options());
        expect(retainedIds()).toEqual([...candidates, "unaffected"]);
      } else {
        expect(await work).toBe(1);
        expect(retainedIds()).toEqual(candidates);
      }
    } finally {
      release.resolve();
      await Promise.allSettled([work]);
    }
  },
);

it("bounds retention selection by age so unexpired rows are not fetched", async () => {
  // Every row is newer than the rule, so nothing can be removed. The age
  // cutoff must keep SQL from returning those rows: reading them would walk
  // each archive_blob overflow chain stored after created_at.
  const BLOB_BYTES = 128 * 1024;
  const ROWS = 320;
  const blob = Buffer.alloc(BLOB_BYTES, 7);
  for (let index = 0; index < ROWS; index += 1) {
    const id = `unexpired-${String(index).padStart(3, "0")}`;
    rows(
      db()
        .insertInto("session_transcript_archives")
        .values({
          session_id: id,
          session_key: `agent:main:${id}`,
          generation: "retained-generation",
          archive_name: `${id}.retention-test`,
          archive_sha256: createHash("sha256").update(id).digest("hex"),
          encoding: "identity",
          reason: "deleted",
          // Newer than nowMs - olderThanMs (1000 - 10), so none can expire.
          created_at: 995,
          published_at: 1,
          archive_blob: blob,
        }),
    );
  }

  // The unbounded read (the single-row `read` path) still sees them, so the
  // fixture genuinely has rows the planner would otherwise return.
  const unbounded = readSessionArchivePruningInDatabase(database, ARCHIVE_RETENTION_BATCH_SIZE, 0);
  expect(unbounded.archives).toHaveLength(ARCHIVE_RETENTION_BATCH_SIZE);

  // The retention read is bounded: no row is newer than the cutoff, so the
  // index search returns none and no table row (nor its blob) is fetched.
  const bounded = readSessionArchivePruningInDatabase(
    database,
    ARCHIVE_RETENTION_BATCH_SIZE,
    0,
    1000 - 10,
  );
  expect(bounded.archives).toEqual([]);

  expect(
    await prunePublishedSessionArchivesByRetention({
      scope: options(),
      nowMs: 1000,
      rules: [{ reason: "deleted", olderThanMs: 10 }],
    }),
  ).toBe(0);
  expect(retainedIds()).toHaveLength(ROWS);
});

it("forwards the shortest rule's cutoff through the production retention owner", async () => {
  // The owner must pass the cutoff to the adapter; zero deletions and retained
  // rows alone hold even without it, so observe the boundary argument itself.
  seed("unexpired", { created_at: 995 });
  const seen: Array<number | undefined> = [];
  interceptArchives((archives) => ({
    readRetentionCandidates: async (offset, createdBefore) => {
      seen.push(createdBefore);
      return archives.readRetentionCandidates(offset, createdBefore);
    },
  }));
  expect(
    await prunePublishedSessionArchivesByRetention({
      scope: options(),
      nowMs: 1000,
      rules: [
        { reason: "deleted", olderThanMs: 10 },
        { reason: "reset", olderThanMs: 500 },
      ],
    }),
  ).toBe(0);
  expect(seen.length).toBeGreaterThan(0);
  // nowMs (1000) minus the shortest rule (10) is the exclusive created_at bound.
  expect(new Set(seen)).toEqual(new Set([990]));
});

it("still selects rows older than the shortest rule", async () => {
  seed("newer-than-cutoff", { created_at: 995 });
  seed("old-deleted", { created_at: 100 });
  seed("old-reset", { created_at: 100, reason: "reset" });
  expect(
    await prunePublishedSessionArchivesByRetention({
      scope: options(),
      nowMs: 1000,
      rules: [
        { reason: "deleted", olderThanMs: 10 },
        { reason: "reset", olderThanMs: 950 },
      ],
    }),
  ).toBe(1);
  // newer-than-cutoff (995) is inside the 990 bound; old-reset is younger than
  // its own 950 ms rule even though it sits below the bound.
  expect(retainedIds()).toEqual(["newer-than-cutoff", "old-reset"]);
});

it("retains rows when only the longest rule could have expired them", async () => {
  // The SQL bound uses the shortest rule; the per-reason check must still
  // reject a row that is older than that bound but younger than its own rule.
  seed("younger-than-reset", { created_at: 900, reason: "reset" });
  expect(
    await prunePublishedSessionArchivesByRetention({
      scope: options(),
      nowMs: 1000,
      rules: [
        { reason: "deleted", olderThanMs: 10 },
        { reason: "reset", olderThanMs: 500 },
      ],
    }),
  ).toBe(0);
  expect(retainedIds()).toEqual(["younger-than-reset"]);
});
