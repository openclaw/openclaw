import fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { expect, it as baseIt, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
} from "../../../test/helpers/promise.js";
import {
  observeHostDataSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { listDirectoryTreeStrict } from "../../infra/directory-walk.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createSessionEntryWithTranscript } from "./session-accessor.entry-mutation.js";
import { loadSessionEntryForAdmission } from "./session-accessor.sqlite-entry-admission.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import {
  readCurrentProjectionSnapshot,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import { readActiveTranscriptEntryAnchorFromProjection } from "./session-accessor.sqlite-transcript-anchor.js";
import {
  appendTranscriptEventsInTransaction,
  rewriteSqliteTranscriptEventRowsInTransaction,
} from "./session-accessor.sqlite-transcript-store.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import {
  readActiveTranscriptEntryAnchorAsync as readAnchor,
  readSessionTranscriptAnchorsAsync as readAnchors,
} from "./session-transcript-anchor-read.js";
import {
  prepareSessionTranscriptAnchorMessageReader as prepareMessageReader,
  readSessionTranscriptAnchorFactsInDatabase as readFacts,
} from "./session-transcript-anchor-read.kernel.js";
import { readSessionTranscriptHydrationRequest } from "./session-transcript-hydration-read.worker.js";
import { prepareSessionTranscriptHydration } from "./session-transcript-hydration.js";
import { historyLane, sessionStoreLane } from "./session-transcript-worker-resources.js";
import { withOwnedSessionTranscriptWrites } from "./transcript-write-context.js";

const events = [
  { type: "session", id: "anchors", version: 3 },
  {
    type: "message",
    id: "question",
    parentId: null,
    message: { role: "user", content: "question", idempotencyKey: "question-key" },
  },
  message("answer", "question", "answer", "answer-run"),
  message("alternate", "question", "other branch"),
  { type: "leaf", id: "selected-leaf", parentId: "alternate", targetId: "answer" },
];

function transcriptScope(state: OpenClawTestState) {
  return {
    agentId: "main",
    env: state.env,
    sessionId: "anchors",
    sessionKey: "agent:main:anchors",
    storePath: state.statePath("transcript.sqlite"),
  };
}

type Scope = ReturnType<typeof transcriptScope>;

function openDatabase(scope: Scope) {
  return openOpenClawAgentDatabase({
    agentId: scope.agentId,
    env: scope.env,
    path: scope.storePath,
  });
}

async function seedDatabase(scope: Scope) {
  await replaceTranscriptEvents(scope, events);
  const database = openDatabase(scope);
  const resolved = { ...scope, path: database.path };
  return {
    database,
    resolved,
    writeEntry: (entry: Parameters<typeof writeSessionEntry>[2]) =>
      runSqliteImmediateTransactionSync(database.db, () =>
        writeSessionEntry(database, scope.sessionKey, entry),
      ),
    append: (event: ReturnType<typeof message>) =>
      runSqliteImmediateTransactionSync(database.db, () =>
        appendTranscriptEventsInTransaction(database, resolved, [event]),
      ),
  };
}

function incognitoScope(state: OpenClawTestState): Scope {
  return {
    ...transcriptScope(state),
    sessionKey: "agent:main:dashboard:incognito-anchors",
    storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env }),
  };
}

function initializeIncognito(scope: Scope) {
  return createSessionEntryWithTranscript(scope, () => ({
    ok: true,
    entry: { incognito: true, sessionId: scope.sessionId, updatedAt: 1 },
    transcriptEvents: events,
  }));
}

function expectRebuilding(read: Promise<unknown>, scope: Scope) {
  return expect(read).rejects.toMatchObject({
    name: "SessionTranscriptProjectionUnavailableError",
    sessionId: scope.sessionId,
    reason: "rebuilding",
  });
}

function replacementGate() {
  const entered = createDeferred();
  const release = createDeferred();
  return {
    async hold<T>(value: T) {
      entered.resolve();
      await release.promise;
      return value;
    },
    async rejects(pending: Promise<unknown>, replace: () => Promise<void>, error: string) {
      try {
        await awaitGateBeforeSettlement(entered.promise, pending, "Read bypassed replacement gate");
        await replace();
        release.resolve();
        await expect(pending).rejects.toThrow(error);
      } finally {
        release.resolve();
        await pending.catch(() => undefined);
      }
    },
  };
}

function trackProjection(database: ReturnType<typeof openDatabase>) {
  const statements = trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["projection", "watermark"],
    (sql) =>
      sql.includes('"session_transcript_index_state"')
        ? "projection"
        : sql.includes('as "max_seq"')
          ? "watermark"
          : null,
  );
  return { ...statements, [Symbol.dispose]: statements.restore };
}

const it = baseIt.extend<{ state: OpenClawTestState; scope: Scope }>({
  state: async ({ task: _task }, use) => {
    try {
      await withOpenClawTestState({ label: "transcript-anchors" }, use);
    } finally {
      memorySessionActorOwners.reset();
    }
  },
  scope: async ({ state }, use) => use(transcriptScope(state)),
});

function message(id: string, parentId: string | null, content: string, runId?: string) {
  return {
    type: "message",
    id,
    parentId,
    message: { role: "assistant", content, ...(runId ? { __openclaw: { runId } } : {}) },
  };
}

function expectTailMessage(entries: unknown, entryId: string, content: string) {
  expect(entries).toContainEqual(
    expect.objectContaining({
      entryId,
      message: expect.objectContaining({ content }),
    }),
  );
}

it("keeps replay tails metadata-only unless message payloads are selected", async ({ scope }) => {
  await createSessionEntryWithTranscript(scope, () => ({
    ok: true,
    entry: { sessionId: scope.sessionId, updatedAt: 1 },
  }));
  await replaceTranscriptEvents(scope, [
    ...events.slice(0, 2),
    message("untagged", "question", "metadata-only answer"),
    message("tagged", "untagged", "selected answer", "tail-run"),
  ]);
  const selection = {
    entryIds: ["question"],
    afterSeq: 1,
    replayValidation: { allowInitial: false },
  };
  const metadata = await readAnchors(scope, selection);
  expect(metadata.replayValidated).toBe("current");
  expect(metadata.tail?.entries).toEqual([
    { entryId: "untagged", role: "assistant" },
    { entryId: "tagged", role: "assistant", runId: "tail-run" },
  ]);
  const selected = await readAnchors(scope, {
    ...selection,
    includeMessagesForRunId: "tail-run",
  });
  expect(selected.tail?.entries[0]).toEqual({ entryId: "untagged", role: "assistant" });
  expect(selected.tail?.entries[1]).toMatchObject({
    entryId: "tagged",
    anchor: { entryId: "tagged" },
    message: { role: "assistant", content: "selected answer" },
  });
});

it("settles callback-owned tail reads while independent history waits on the writer", async ({
  scope,
}) => {
  await replaceTranscriptEvents(scope, events);
  openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
  const independentRead = createDeferred();
  const blockedHistory = createDeferred<never>();
  void blockedHistory.promise.catch(() => {});
  const spy = vi.spyOn(historyLane.pool, "run").mockImplementation(() => {
    independentRead.resolve();
    return blockedHistory.promise;
  });
  let accepted = false;
  const reading = readAnchors(
    scope,
    { entryIds: ["question"], afterSeq: 1, includeMessagesForRunId: "answer-run" },
    undefined,
    (facts) => {
      expect(facts.anchors).toContainEqual(expect.objectContaining({ entryId: "question" }));
      expect(facts.tail?.entries).toContainEqual(
        expect.objectContaining({ entryId: "answer", runId: "answer-run" }),
      );
      accepted = true;
    },
  );
  try {
    await Promise.race([
      reading,
      independentRead.promise.then(() => {
        throw new Error("Tail acceptance waited on independent history custody");
      }),
    ]);
    expect(accepted).toBe(true);
  } finally {
    blockedHistory.reject(new Error("Synthetic history custody released"));
    await reading.catch(() => {});
    spy.mockRestore();
  }
});

it("rejects an async anchor consumer on the selected execution owner", async ({ scope }) => {
  await createSessionEntryWithTranscript(scope, () => ({
    ok: true,
    entry: { sessionId: scope.sessionId, updatedAt: 1 },
  }));
  await replaceTranscriptEvents(scope, events);
  const { databaseClaim } = await loadSessionEntryForAdmission(scope);
  if (!("kind" in databaseClaim) || databaseClaim.kind !== "worker" || !databaseClaim.reader) {
    throw new Error("Expected admitted durable session reader");
  }
  try {
    await withOwnedSessionTranscriptWrites(
      {
        sessionTarget: scope,
        sessionReader: databaseClaim.reader,
        withTranscriptWrite: async (write) => write(),
      },
      async () => {
        let consumed = false;
        await expect(
          readAnchors(
            scope,
            { entryIds: ["question"] },
            undefined,
            // oxlint-disable-next-line typescript/no-misused-promises -- Exercise runtime rejection of an async consumer.
            async (facts) => {
              expect(facts.anchors).toMatchObject([{ entryId: "question" }]);
              consumed = true;
            },
          ),
        ).rejects.toThrow("must remain synchronous");
        expect(consumed).toBe(true);
      },
    );
  } finally {
    await databaseClaim.release();
  }
});

it("reads active anchors and raw tail facts without caller SQL, including cold discovery", async ({
  scope,
  state,
}) => {
  await replaceTranscriptEvents(scope, events);
  await closeOpenClawAgentDatabaseByPathAsync(scope.storePath);
  const absentPath = state.statePath("absent.sqlite");
  const absentScope = { ...scope, storePath: absentPath };
  const hostSql = observeHostDataSql();
  try {
    const result = await readAnchors(scope, {
      entryIds: ["question", "answer", "alternate", "missing"],
      afterSeq: 1,
    });
    const anchorBase = {
      agentId: scope.agentId,
      sessionId: scope.sessionId,
      sessionKey: scope.sessionKey,
      storePath: scope.storePath,
      generation: expect.any(String),
    };
    expect(result.anchors).toEqual([
      {
        ...anchorBase,
        entryId: "question",
        rawSeq: 1,
        effectiveParentId: null,
        activeMessagePosition: 0,
        idempotencyKey: "question-key",
      },
      {
        ...anchorBase,
        entryId: "answer",
        rawSeq: 2,
        effectiveParentId: "question",
        activeMessagePosition: 1,
      },
    ]);
    expect(result.anchors[0]?.generation).toBe(result.anchors[1]?.generation);
    expect(result.tail).toEqual({
      lastSeq: 4,
      entries: [
        { entryId: "answer", role: "assistant", runId: "answer-run", anchor: result.anchors[1] },
        { entryId: "alternate", role: "assistant" },
      ],
    });
    await expect(readAnchor({ ...scope, entryId: "question" })).resolves.toEqual(result.anchors[0]);
    await expect(
      readAnchors({ ...scope, sessionId: "missing" }, { entryIds: ["question"] }),
    ).resolves.toEqual({ anchors: [] });
    await expect(readAnchor({ ...absentScope, entryId: "question" })).resolves.toBeUndefined();
    const consumeInitial = vi.fn();
    await expect(
      readAnchors(
        absentScope,
        { entryIds: [], replayValidation: { allowInitial: true } },
        undefined,
        consumeInitial,
      ),
    ).resolves.toEqual({ anchors: [], replayValidated: "initial" });
    expect(consumeInitial).toHaveBeenCalledWith({ anchors: [], replayValidated: "initial" });
    expect(hostSql.queries).toEqual([]);
  } finally {
    hostSql.restore();
  }
  await expect(fs.stat(absentPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it.for([false, true])(
  "lets writers finish while hydration waits (changed=%s)",
  async (changed, { scope }) => {
    const { append } = await seedDatabase(scope);
    const entered = createDeferred();
    const release = createDeferred();
    const run = sessionStoreLane.pool.run.bind(sessionStoreLane.pool);
    let held = false;
    const delayed = vi.spyOn(sessionStoreLane.pool, "run").mockImplementation(async (...args) => {
      const reply = await run(...args);
      if (!held) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return reply;
    });
    const consume = vi.fn(
      (
        prepared: import("./session-transcript-worker.types.js").PreparedSessionTranscriptHydration,
      ) => {
        if (prepared.kind !== "bounded") {
          throw new Error("Expected bounded hydration");
        }
        expect(prepared.snapshot.events).toEqual(
          changed
            ? expect.arrayContaining([expect.objectContaining({ id: "later" })])
            : expect.not.arrayContaining([expect.objectContaining({ id: "later" })]),
        );
      },
    );
    const hydration = prepareSessionTranscriptHydration(scope, { maxBytes: 4096, maxEvents: 10 });
    const reading = hydration.readCohort!(
      { sessionKey: scope.sessionKey, entryIds: ["question"] },
      consume,
    );
    let writer: Promise<void> | undefined;
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        reading,
        "Hydration never entered the worker",
      );
      writer = runOpenClawAgentWriteAdmission(
        { agentId: scope.agentId, path: scope.storePath, env: scope.env },
        () => {
          if (changed) {
            append(message("later", "answer", "new response", "later-run"));
          }
        },
      );
      expect(
        await Promise.race([writer.then(() => true), nextEventLoopTurn().then(() => false)]),
      ).toBe(true);
      expect(consume).not.toHaveBeenCalled();
      release.resolve();
      await reading;
      expect(consume).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await Promise.allSettled([reading, writer]);
      delayed.mockRestore();
    }
  },
);

it.for([
  "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?",
  "UPDATE session_transcript_index_state SET indexed_seq = indexed_seq - 1 WHERE session_id = ?",
  "UPDATE session_transcript_active_events SET context_eligible = NULL WHERE session_id = ?",
])("refuses stale projection anchors without rebuilding: %s", async (invalidate, { scope }) => {
  await replaceTranscriptEvents(scope, events);
  const database = openDatabase(scope);
  database.db.prepare(invalidate).run(scope.sessionId);
  const version = database.db.prepare("PRAGMA data_version");
  const before = version.get();
  const hostSql = observeHostDataSql();
  try {
    const result = await readAnchors(scope, {
      entryIds: ["question", "answer"],
      afterSeq: 0,
    });
    expect(result.anchors).toEqual([]);
    expect(result.tail?.entries.every((entry) => entry.anchor === undefined)).toBe(true);
    await expectRebuilding(
      readAnchors(scope, {
        entryIds: ["question", "answer"],
        afterSeq: 0,
        includeMessagesForRunId: "answer-run",
      }),
      scope,
    );
    const hydrate = prepareSessionTranscriptHydration(scope, { maxBytes: 4096, maxEvents: 10 });
    const retirementEntered = createDeferred();
    const releaseRetirement = createDeferred();
    let following: Promise<void> | undefined;
    const retirement = vi.spyOn(historyLane.pool, "rotate").mockImplementation(() => {
      following ??= runOpenClawAgentWriteAdmission(
        { agentId: scope.agentId, env: scope.env, path: scope.storePath },
        () => {},
      );
      retirementEntered.resolve();
      return Promise.race([following, releaseRetirement.promise]);
    });
    const reading = hydrate.readCohort!(
      { sessionKey: scope.sessionKey, entryIds: ["question"] },
      () => {
        throw new Error("Stale hydration must not publish anchors");
      },
    );
    try {
      await expectRebuilding(
        Promise.race([
          reading,
          retirementEntered.promise.then(() => {
            throw new Error("Hydration cleanup waits on the writer queued behind its cohort");
          }),
        ]),
        scope,
      );
    } finally {
      releaseRetirement.resolve();
      await Promise.allSettled([reading, following]);
      retirement.mockRestore();
    }
    expect(hostSql.queries).toEqual([]);
  } finally {
    hostSql.restore();
  }
  expect(version.get()).toEqual(before);
});

it("validates a through-anchor in one statement and observes later source writes", async ({
  scope,
}) => {
  const entry = {
    sessionId: scope.sessionId,
    updatedAt: 1,
    lifecycleRevision: "original",
    permissionMode: "full" as const,
  };
  const { database, resolved, writeEntry } = await seedDatabase(scope);
  writeEntry(entry);
  const through = readFacts(database, resolved, { entryIds: ["answer"] }).anchors[0]!;
  const selection = {
    entryIds: [],
    contextValidation: { through, expectedAuthority: entry },
  };
  const read = () => readFacts(database, resolved, selection);
  const native = requireNativeSqliteDatabase(database.db);
  {
    const statements = trackSqliteStatementExecutions(native, ["reads"], (sql) =>
      /^(select|with)\b/i.test(sql) ? "reads" : null,
    );
    using _ = { [Symbol.dispose]: statements.restore };
    using envelopes = vi.spyOn(native, "exec");
    expect(read()).toEqual({ anchors: [], contextValidated: true });
    expect(statements.counts).toEqual({ reads: 1 });
    expect(envelopes).not.toHaveBeenCalled();

    expect(readFacts(database, resolved, { ...selection, includeWatermark: true })).toMatchObject({
      contextValidated: true,
      watermark: { maxSeq: 4 },
    });
    expect(envelopes.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "COMMIT"]);
  }

  for (const changedEntry of [
    { ...entry, permissionMode: "workspace" as const },
    { ...entry, lifecycleRevision: "replacement" },
  ]) {
    writeEntry(changedEntry);
    expect(read).toThrow("changed lifecycle or permissions");
  }
  writeEntry(entry);
  expect(read().contextValidated).toBe(true);

  await replaceTranscriptEvents(scope, events);
  expect(read).toThrow("Completed-turn transcript anchor changed");
});

it("keeps a completed-turn anchor across a later reply's display media for open and reopened readers", async ({
  scope,
}) => {
  const entry = {
    sessionId: scope.sessionId,
    updatedAt: 1,
    lifecycleRevision: "original",
    permissionMode: "full" as const,
  };
  const { database, resolved, writeEntry, append } = await seedDatabase(scope);
  writeEntry(entry);
  const through = readFacts(database, resolved, { entryIds: ["answer"] }).anchors[0]!;
  const selection = { entryIds: [], contextValidation: { through, expectedAuthority: entry } };
  const later = message("later", "answer", "Here is the chart.\nMEDIA:./chart.png", "later-run");
  append(later);
  const rewriteLater = (db: typeof database, patch: Record<string, unknown>) => {
    const row = readTranscriptEventRows(db, scope.sessionId).find(
      (candidate) => JSON.parse(candidate.eventJson).id === "later",
    )!;
    const current = JSON.parse(row.eventJson);
    runSqliteImmediateTransactionSync(db.db, () =>
      rewriteSqliteTranscriptEventRowsInTransaction(db, resolved, [
        {
          seq: row.seq,
          expectedEventJson: row.eventJson,
          event: { ...current, message: { ...current.message, ...patch } },
        },
      ]),
    );
  };
  // Chat media enrichment keeps the model reply and adds display blocks and managed URLs.
  rewriteLater(database, {
    openclawDisplayContent: [
      { type: "text", text: "Here is the chart." },
      { type: "image", artifactId: "artifact_managed_image_chart", mimeType: "image/png" },
    ],
    openclawDelivery: { mediaUrls: ["./chart.png"] },
  });
  expect(readFacts(database, resolved, selection).contextValidated).toBe(true);
  await expect(readAnchors(scope, selection)).resolves.toMatchObject({ contextValidated: true });
  await closeOpenClawAgentDatabaseByPathAsync(scope.storePath);
  await expect(readAnchors(scope, selection)).resolves.toMatchObject({ contextValidated: true });

  // Model-visible changes to the later reply still revoke the earlier anchor.
  const reopened = openDatabase(scope);
  for (const patch of [
    { content: "A different chart." },
    { openclawDelivery: { mediaUrls: ["./chart.png"], tts: { tagged: true, text: "spoken" } } },
  ]) {
    const current = readFacts(reopened, resolved, { entryIds: ["answer"] }).anchors[0]!;
    const fenced = {
      entryIds: [],
      contextValidation: { through: current, expectedAuthority: entry },
    };
    expect(readFacts(reopened, resolved, fenced).contextValidated).toBe(true);
    rewriteLater(reopened, patch);
    expect(() => readFacts(reopened, resolved, fenced)).toThrow(
      "Completed-turn transcript anchor changed",
    );
  }
});

it("reads a standalone watermark in one statement and observes committed appends and rewrites", async ({
  scope,
}) => {
  const { database, resolved, append } = await seedDatabase(scope);
  const selection = { entryIds: [], includeWatermark: true };
  const read = () => readFacts(database, resolved, selection);
  const native = requireNativeSqliteDatabase(database.db);
  using envelopes = vi.spyOn(native, "exec");
  using statements = trackProjection(database);
  const initial = read();
  expect(initial).toEqual({
    anchors: [],
    watermark: { generation: expect.any(String), maxSeq: 4 },
  });
  expect(statements.counts).toEqual({ projection: 0, watermark: 1 });
  expect(envelopes).not.toHaveBeenCalled();

  for (const extra of [
    { entryIds: ["answer"] },
    { includeHeader: true },
    { afterSeq: undefined },
  ]) {
    envelopes.mockClear();
    expect(readFacts(database, resolved, { ...selection, ...extra }).watermark).toEqual(
      initial.watermark,
    );
    expect(envelopes.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "COMMIT"]);
  }

  append(message("later", "answer", "later"));
  expect(read().watermark).toEqual({ ...initial.watermark, maxSeq: 5 });
  await replaceTranscriptEvents(scope, events);
  const rewritten = read().watermark;
  expect(rewritten).toEqual({ generation: expect.any(String), maxSeq: 4 });
  expect(rewritten?.generation).not.toBe(initial.watermark?.generation);
});

it("returns a reply tail and its current watermark from one projection snapshot", async ({
  scope,
}) => {
  const { database, resolved, append } = await seedDatabase(scope);
  const selection = {
    entryIds: ["question"],
    afterSeq: 1,
    includeMessagesForRunId: "answer-run",
    includeWatermark: true,
  };
  const readMessage = await prepareMessageReader(selection);
  using statements = trackProjection(database);
  const read = () => readFacts(database, resolved, selection, readMessage);
  const initial = read();
  expect(initial.watermark?.maxSeq).toBe(4);
  expectTailMessage(initial.tail?.entries, "answer", "answer");
  expect(statements.counts).toEqual({ projection: 1, watermark: 0 });

  append(message("new-answer", "answer", "new answer", "answer-run"));
  const before = { ...statements.counts };
  const updated = read();
  expect(updated.watermark).toEqual({ ...initial.watermark, maxSeq: 5 });
  expectTailMessage(updated.tail?.entries, "new-answer", "new answer");
  expect(statements.counts.projection - before.projection).toBe(1);
  expect(statements.counts.watermark - before.watermark).toBe(0);

  runSqliteImmediateTransactionSync(database.db, () => {
    database.db
      .prepare(
        `INSERT INTO session_transcript_cold_archives
           (session_id, generation, archive_name, archive_sha256, event_count,
            raw_bytes, archive_bytes, last_seq, archived_at, storage)
           VALUES (?, 'archive-generation', 'synthetic', ?, 6, 0, 0, 5, 1, 'file')`,
      )
      .run(scope.sessionId, "0".repeat(64));
  });
  expect(read).toThrow("is in cold storage");
  runSqliteImmediateTransactionSync(database.db, () => {
    database.db
      .prepare("DELETE FROM session_transcript_cold_archives WHERE session_id = ?")
      .run(scope.sessionId);
  });
  const beforeRestoredRead = { ...statements.counts };
  expect(read().watermark).toEqual(updated.watermark);
  expect(statements.counts.projection - beforeRestoredRead.projection).toBe(1);
  expect(statements.counts.watermark - beforeRestoredRead.watermark).toBe(0);
});

it("reuses bounded message payloads for presence without treating an omitted message as absent", async ({
  scope,
}) => {
  const metadata = {
    type: "custom",
    id: "metadata",
    parentId: null,
    customType: "fixture",
    data: {},
    message: { role: "user", content: "metadata is not a message event" },
  };
  await replaceTranscriptEvents(scope, [events[0], metadata]);
  const read = async (maxBytes = 4096) => {
    const sql = observeHostDataSql();
    try {
      const result = await readSessionTranscriptHydrationRequest(
        {
          kind: "transcript-hydration",
          database: { agentId: scope.agentId, path: scope.storePath },
          target: scope,
          resolvedScope: { ...scope, path: scope.storePath },
          limits: { maxBytes, maxEvents: 10 },
          transcript: {
            sessionKey: scope.sessionKey,
            entryIds: [],
            includeMessagePresence: true,
          },
        },
        undefined,
        {
          signal: new AbortController().signal,
          runNativeSection: async (run) => run(),
          throwIfCancelled() {},
        },
      );
      if (result.kind !== "bounded") {
        throw new Error("Expected bounded transcript hydration");
      }
      return {
        result,
        probed: sql.queries.some((query) =>
          query.startsWith('select "seq" from "transcript_event_identities"'),
        ),
      };
    } finally {
      sql.restore();
    }
  };
  expect((await read()).result.transcript?.messagePresence).toBe(false);
  await replaceTranscriptEvents(scope, [
    events[0],
    metadata,
    {
      type: "message",
      id: "question",
      parentId: "metadata",
      message: { role: "user", content: "message ".repeat(128) },
    },
  ]);
  const included = await read();
  expect(included.result.transcript?.messagePresence).toBe(true);
  expect(included.probed).toBe(false);
  const omitted = await read(256);
  expect(omitted.result.snapshot.events).not.toContainEqual(
    expect.objectContaining({ type: "message" }),
  );
  expect(omitted.result.transcript?.messagePresence).toBe(true);
  expect(omitted.probed).toBe(true);
  await replaceTranscriptEvents(scope, [events[0]]);
  expect((await read()).result.transcript?.messagePresence).toBe(false);
});

it("borrows one ready projection for anchors and payloads without extending its source or snapshot", async ({
  scope,
}) => {
  const { database, resolved } = await seedDatabase(scope);
  database.db
    .prepare("UPDATE session_windows SET transcript_updated_at = 41 WHERE session_id = ?")
    .run(scope.sessionId);
  const selection = {
    entryIds: ["question", "answer"],
    afterSeq: 1,
    includeMessagesForRunId: "answer-run",
    includeWatermark: true,
  };
  const readMessage = await prepareMessageReader(selection);
  using peer = new DatabaseSync(database.path);
  using statements = trackProjection(database);
  let borrowed: CurrentTranscriptProjection | undefined;
  const result = readCurrentProjectionSnapshot(database, resolved, (projection) => {
    borrowed = projection;
    expect(projection.version).toMatchObject({ rawSeq: 4, updatedAt: 41 });
    peer
      .prepare("UPDATE session_windows SET transcript_updated_at = 42 WHERE session_id = ?")
      .run(scope.sessionId);
    peer
      .prepare("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?")
      .run(scope.sessionId);
    for (const target of [
      { ...resolved, sessionId: "another-transcript" },
      { ...resolved, sessionKey: "agent:main:another-key" },
      { ...resolved, agentId: "another-agent" },
    ]) {
      expect(() => readFacts(database, target, selection, readMessage, projection)).toThrow(
        "differs from its selected session snapshot",
      );
    }
    expect(() =>
      readFacts(
        { ...database, path: `${database.path}.replacement` },
        resolved,
        selection,
        readMessage,
        projection,
      ),
    ).toThrow("differs from its selected session snapshot");
    return readFacts(database, resolved, selection, readMessage, projection);
  });
  expect(result).toMatchObject({
    kind: "value",
    value: {
      watermark: { generation: borrowed?.version.generation, maxSeq: 4 },
      anchors: [
        { entryId: "question", rawSeq: 1 },
        { entryId: "answer", rawSeq: 2 },
      ],
      tail: {
        entries: [
          {
            entryId: "answer",
            message: { role: "assistant", content: "answer" },
            anchor: { entryId: "answer", activeMessagePosition: 1 },
          },
          { entryId: "alternate", role: "assistant" },
        ],
      },
    },
  });
  expect(statements.counts).toEqual({ projection: 1, watermark: 0 });
  expect(borrowed).toBeDefined();
  expect(() => readActiveTranscriptEntryAnchorFromProjection(borrowed!, "question")).toThrow(
    "requires its selected session snapshot",
  );
  expect(() => readFacts(database, resolved, selection, readMessage)).toThrow(
    "projection is rebuilding",
  );
});

it("rejects a physical replacement while target discovery is suspended", async ({
  scope,
  state,
}) => {
  await replaceTranscriptEvents(scope, events);
  await closeOpenClawAgentDatabaseByPathAsync(scope.storePath);
  const gate = replacementGate();
  const run = historyLane.pool.run.bind(historyLane.pool);
  using _ = vi.spyOn(historyLane.pool, "run").mockImplementation(async (...args) => {
    const input = args[0];
    let completedDiscovery = false;
    const reply = await run(async () => {
      const request = typeof input === "function" ? await input() : input;
      completedDiscovery =
        request.kind === "session-store-target" &&
        Array.isArray(request.request.registeredDatabases);
      return request;
    }, args[1]);
    if (!completedDiscovery) {
      return reply;
    }
    expect(reply).toMatchObject({ ok: true, value: { kind: "session-store-target" } });
    expect(reply).not.toHaveProperty("value.readError");
    return gate.hold(reply);
  });
  await gate.rejects(
    readAnchor({ ...scope, entryId: "question" }),
    async () => {
      const originalPath = state.statePath("original.sqlite");
      await fs.rename(scope.storePath, originalPath);
      await fs.copyFile(originalPath, scope.storePath);
    },
    "SQLite database file identity changed before existing-only open",
  );
});

it("joins the retained anchor reader when closing its original logical store path", async ({
  state,
}) => {
  const scope = { ...transcriptScope(state), storePath: state.statePath("custom.sqlite") };
  const requestedPath = state.statePath("custom.json");
  await replaceTranscriptEvents(scope, events);
  await closeOpenClawAgentDatabaseByPathAsync(scope.storePath);
  await expect(
    readAnchor({
      ...scope,
      storePath: requestedPath,
      entryId: "question",
    }),
  ).resolves.toMatchObject({ entryId: "question", storePath: scope.storePath });

  const claimSoleCustody = () => {
    const raw = new DatabaseSync(scope.storePath);
    try {
      // A retained WAL connection prevents sole custody even between read transactions.
      raw.exec("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
    } finally {
      raw.close();
    }
  };
  expect(claimSoleCustody).toThrow(/database is locked/);
  await closeOpenClawAgentDatabaseByPathAsync(requestedPath, scope.agentId);
  expect(claimSoleCustody).not.toThrow();
});

it("keeps incognito anchors with their memory owner without creating durable state", async ({
  state,
}) => {
  const scope = incognitoScope(state);
  const inventory = () =>
    listDirectoryTreeStrict(state.stateDir).then((entries) =>
      entries.map((entry) => entry.relativePath),
    );
  await initializeIncognito(scope);
  await expect(readAnchor({ ...scope, entryId: "question" })).resolves.toMatchObject({
    entryId: "question",
    rawSeq: 1,
  });
  await expect(inventory()).resolves.toEqual([]);
  memorySessionActorOwners.closeDatabase({ agentId: scope.agentId, path: scope.storePath });
  await expect(readAnchor({ ...scope, entryId: "question" })).resolves.toBeUndefined();
  await expect(inventory()).resolves.toEqual([]);
});

it("rejects memory owner replacement while acquiring transcript read custody", async ({
  state,
}) => {
  const scope = incognitoScope(state);
  await initializeIncognito(scope);
  const gate = replacementGate();
  const database = { agentId: scope.agentId, path: scope.storePath };
  const owner = memorySessionActorOwners.read(database)!;
  const acquire = owner.acquireExisting.bind(owner);
  using _ = vi
    .spyOn(owner, "acquireExisting")
    .mockImplementationOnce(async (...args) => gate.hold(await acquire(...args)));
  await gate.rejects(
    readAnchors(scope, {
      entryIds: ["question"],
      afterSeq: 1,
      includeMessagesForRunId: "answer-run",
    }),
    async () => {
      memorySessionActorOwners.closeDatabase(database);
      await initializeIncognito(scope);
    },
    "closed",
  );
});
