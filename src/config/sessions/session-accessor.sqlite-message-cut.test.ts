import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { assert, afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { SqliteJsonlReadBudgetExceededError } from "../../infra/sqlite-jsonl-budget-error.js";
import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  buildStatusMessageParts,
  statusModelRefs,
} from "../../status/status-message.test-support.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { canReadSessionAccess } from "./session-access.js";
import {
  appendTranscriptEvent as appendEvent,
  appendTranscriptMessage as appendMessage,
  forkSessionAtMessage as fork,
  listSessionBranches as branches,
  listSessionParticipantsReadOnly as participantsFor,
  loadSessionEntry as readEntry,
  loadTranscriptEvents as readEvents,
  readSessionTranscriptMessageEventPage as readPage,
  readSessionTranscriptMessageEvents as readMessages,
  rewindSessionToMessage as rewind,
  switchSessionBranch as switchBranch,
  updateSessionEntry as updateEntry,
  upsertSessionEntryCore as upsertEntry,
} from "./session-accessor.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import {
  agentId,
  sessionKey,
  sourceExpectedState,
  useSessionMessageCutFixtures,
} from "./session-accessor.sqlite-message-cut.test-support.js";
import { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { readTranscriptGenerationInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { refuseInPlaceSessionMessageCutInDatabase } from "./session-message-cut-in-place.kernel.js";
import { SESSION_MESSAGE_CUT_MAX_BYTES } from "./session-message-cut-read.js";
import { waitForSessionTranscriptIndexReconcilesInStateDir } from "./session-transcript-reconcile.js";
import type { InternalSessionEntry } from "./types.js";

const { createSession, tempDirs } = useSessionMessageCutFixtures();

async function retainLegacyCheckpoints(
  scope: Parameters<typeof updateEntry>[0] & { sessionId: string },
) {
  const checkpoints = [
    {
      sessionId: scope.sessionId,
      preCompaction: { sessionId: scope.sessionId },
      postCompaction: { sessionId: scope.sessionId },
    },
  ];
  await updateEntry(scope, (entry) => ({ ...entry, compactionCheckpoints: checkpoints }));
  return checkpoints;
}

const activeMessageIds = (scope: Parameters<typeof readMessages>[0]) =>
  readMessages(scope).flatMap(({ event }) =>
    event && typeof event === "object" && "id" in event ? [event.id] : [],
  );

/**
 * Extend the fixture transcript past a lossy compaction: assistant-2 is followed
 * by a degraded compaction, then user-3/assistant-3 become the active leaf.
 * Appending the compaction marks the entry degraded, mirroring production.
 */
async function seedDegradedCompaction(scope: Parameters<typeof appendEvent>[0], stateDir: string) {
  const at = (second: number) =>
    new Date(Date.parse("2026-07-18T00:00:00Z") + second).toISOString();
  await appendEvent(scope, {
    type: "compaction",
    id: "degraded-compaction",
    parentId: "assistant-2",
    timestamp: at(7),
    details: { readFiles: [], modifiedFiles: [], qualityDegraded: true },
  });
  await appendMessage(scope, {
    eventId: "user-3",
    parentId: "degraded-compaction",
    message: { role: "user", content: "third prompt" },
    now: Date.parse("2026-07-18T00:00:00Z") + 8_000,
  });
  await appendMessage(scope, {
    eventId: "assistant-3",
    parentId: "user-3",
    message: { role: "assistant", content: "third answer" },
    now: Date.parse("2026-07-18T00:00:00Z") + 9_000,
  });
  await appendEvent(scope, {
    type: "leaf",
    id: "active-leaf-degraded",
    parentId: "assistant-3",
    timestamp: at(10),
    targetId: "assistant-3",
  });
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
}

/**
 * Chain nine ~1 MiB non-degraded compactions after the fixture's active leaf:
 * a fork cut before them copies a small prefix, so their summaries must never
 * reach the fork read budget (9 MiB would exceed it).
 */
async function seedLargeLaterCompactions(
  scope: Parameters<typeof appendEvent>[0],
  stateDir: string,
) {
  const at = (second: number) =>
    new Date(Date.parse("2026-07-18T00:00:00Z") + second).toISOString();
  let parentId = "assistant-2";
  for (let index = 1; index <= 9; index++) {
    const compactionId = `large-compaction-${index}`;
    await appendEvent(scope, {
      type: "compaction",
      id: compactionId,
      parentId,
      timestamp: at(20 + index * 3),
      details: { readFiles: [], modifiedFiles: [], summary: "x".repeat(1024 * 1024) },
    });
    await appendMessage(scope, {
      eventId: `large-user-${index}`,
      parentId: compactionId,
      message: { role: "user", content: `after compaction ${index}` },
      now: Date.parse("2026-07-18T00:00:00Z") + (20 + index * 3 + 1) * 1_000,
    });
    await appendMessage(scope, {
      eventId: `large-assistant-${index}`,
      parentId: `large-user-${index}`,
      message: { role: "assistant", content: `answer ${index}` },
      now: Date.parse("2026-07-18T00:00:00Z") + (20 + index * 3 + 2) * 1_000,
    });
    parentId = `large-assistant-${index}`;
  }
  await appendEvent(scope, {
    type: "leaf",
    id: "active-leaf-large",
    parentId,
    timestamp: at(20 + 9 * 3 + 3),
    targetId: parentId,
  });
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
}

/** Append a long off-path branch in one transaction: a full navigation scan would iterate it. */
async function seedLongOffPathBranch(
  scope: Awaited<ReturnType<typeof createSession>>["scope"],
  stateDir: string,
  count = 240,
) {
  const at = (second: number) =>
    new Date(Date.parse("2026-07-18T00:00:00Z") + second).toISOString();
  const resolved = resolveSqliteScope(scope);
  const events: TranscriptEvent[] = [];
  let parentId: string | null = "assistant-2";
  for (let index = 0; index < count; index++) {
    const id = `filler-${index}`;
    events.push({
      type: "message",
      id,
      parentId,
      timestamp: at(100 + index),
      message: {
        role: index % 2 === 0 ? "user" : "assistant",
        content: `filler ${index}`,
      },
    });
    parentId = id;
  }
  runOpenClawAgentWriteTransaction(
    (database) =>
      appendTranscriptEventsInTransaction(
        database,
        { ...resolved, sessionId: scope.sessionId },
        events,
      ),
    toDatabaseOptions(resolved),
  );
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
}

/** The shipped /status Compactions line for a stored entry, or null when it renders none. */
function statusCompactionLine(entry: InternalSessionEntry | undefined): string | null {
  const parts = buildStatusMessageParts({
    sessionEntry: entry,
    modelRefs: statusModelRefs({ provider: "openai", model: "proof-model" }),
    agent: { model: "openai/proof-model" },
    config: { agents: { defaults: { userTimezone: "UTC" } } },
    sessionKey,
    sessionScope: "per-sender",
    queue: { mode: "steer", depth: 0 },
    modelAuth: "api-key",
  });
  return parts.text.match(/🧹 Compactions: (.+)/)?.[1] ?? null;
}
async function seedLegacyNavigation(kind: "parentless" | "side-cursor" | "reset-boundary") {
  const stateDir = tempDirs.make(`openclaw-message-cut-${kind}-`);
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const sessionId = `${kind}-source`;
  const key = `agent:main:${kind}`;
  const scope = { agentId, env, sessionId, sessionKey: key };
  const revision = `${kind}-revision`;
  await upsertEntry(scope, { sessionId, lifecycleRevision: revision, updatedAt: 1 });
  const at = (second: number) =>
    new Date(Date.parse("2026-07-19T00:00:00Z") + second).toISOString();
  const message = (id: string, parentId: string | null | undefined, second: number) => ({
    type: "message",
    ...(parentId === undefined ? {} : { parentId }),
    id,
    timestamp: at(second),
    message: { role: id.startsWith("u") ? "user" : "assistant", content: id },
  });
  const shapes = {
    // u2 has no `parentId` key, so the scanner continues it from the leaf a1.
    parentless: [message("u2", undefined, 3)],
    // A side append moves the cursor, not the leaf: u2 re-parents onto a1.
    "side-cursor": [
      {
        type: "custom",
        id: "s",
        customType: "synthetic",
        appendMode: "side",
        parentId: "u1",
        timestamp: at(2),
        data: {},
      },
      message("u2", "s", 3),
      message("a2", "u2", 4),
    ],
    // A reset taken while b1 was active re-roots navigation: a1 predates it.
    "reset-boundary": [
      message("b1", "u1", 2),
      { type: "reset", id: "r1", parentId: "b1", firstKeptEntryId: "b1", timestamp: at(3) },
      message("u2", "r1", 4),
      message("a2", "u2", 5),
    ],
  }[kind];
  const resolved = resolveSqliteScope(scope);
  runOpenClawAgentWriteTransaction(
    (database) =>
      appendTranscriptEventsInTransaction(database, { ...resolved, sessionId }, [
        message("u1", null, 0),
        message("a1", "u1", 1),
        ...shapes,
      ]),
    toDatabaseOptions(resolved),
  );
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
  const canonical = activeMessageIds(scope);
  expect(canonical).toEqual(
    kind === "parentless"
      ? ["u1", "a1", "u2"]
      : [...(kind === "side-cursor" ? ["u1", "a1"] : ["b1"]), "u2", "a2"],
  );
  return { env, scope, key, sessionId, revision, stateDir, canonical };
}

function expectEditorResult(result: unknown, key: string) {
  expect(result).toMatchObject({
    status: "created",
    key,
    editorText: "second prompt",
    editorAttachments: [{ mimeType: "image/png", data: "aW1hZ2U=" }],
    editorMediaRefs: [
      { path: "/state/media/inbound/stored-image.png", contentType: "image/png" },
      { path: "/state/media/inbound/notes.txt", contentType: "text/plain" },
    ],
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("returns missing-session for history navigation in an absent store", async () => {
  const { env } = await createSession();
  const missing = { env, agentId: "absent", sessionKey: "agent:absent:missing" };
  await expect(rewind({ ...missing, entryId: "user-2" })).resolves.toEqual({
    status: "missing-session",
  });
  await expect(switchBranch({ ...missing, leafEntryId: "assistant-2" })).resolves.toEqual({
    status: "missing-session",
  });
  const denied = new Error("Missing-store navigation authority was revoked");
  await expect(
    rewind({
      ...missing,
      entryId: "user-2",
      commitGuard() {
        throw denied;
      },
    }),
  ).rejects.toBe(denied);
});

// Rewind keeps its transcript identity, so the fence retiring pre-rewind readers
// and writers is the rotated transcript generation, not a new session id.
it("rewinds in place and voids the pre-rewind transcript generation", async () => {
  const { env, scope, params } = await createSession();
  const readGeneration = () =>
    readTranscriptGenerationInTransaction(
      openOpenClawAgentDatabase({ agentId, env }),
      scope.sessionId,
    );
  const before = readGeneration();
  const rotatedSessionIds: Array<string | undefined> = [];
  const stop = onSessionIdentityMutation((event) => {
    if (
      event.kind !== "delete" &&
      event.previous.sessionKeys.includes(sessionKey) &&
      event.current.sessionId !== scope.sessionId
    ) {
      rotatedSessionIds.push(event.current.sessionId);
    }
  });
  let result;
  try {
    result = await rewind(params, sourceExpectedState);
  } finally {
    stop();
  }
  assert(result.status === "created");
  expect({
    sessionId: result.entry.sessionId,
    previousSessionId: result.entry.previousSessionId,
    storedSessionId: readEntry(scope)?.sessionId,
    generationRotated: Boolean(before) && readGeneration() !== before,
    rotatedSessionIds,
  }).toEqual({
    sessionId: scope.sessionId,
    previousSessionId: undefined,
    storedSessionId: scope.sessionId,
    generationRotated: true,
    rotatedSessionIds: [],
  });
});

it("refuses a valid physical store replacement before rewind preparation resumes", async () => {
  const { env, scope } = await createSession();
  const database = openOpenClawAgentDatabase({ agentId, env });
  await closeOpenClawAgentDatabaseByPathAsync(database.path);
  const originalPath = `${database.path}.original`;
  const replacementPath = `${database.path}.replacement`;
  fs.copyFileSync(database.path, replacementPath, fs.constants.COPYFILE_EXCL);
  const readStoredState = (pathname: string) => {
    using reader = new DatabaseSync(pathname, { readOnly: true });
    return {
      entries: reader
        .prepare(
          "SELECT session_key, current_session_id, entry_json FROM session_nodes ORDER BY session_key",
        )
        .all(),
      transcripts: reader.prepare("SELECT * FROM transcript_events ORDER BY session_id, seq").all(),
    };
  };
  const before = readStoredState(database.path);
  expect(before.entries).toEqual([
    expect.objectContaining({ session_key: sessionKey, current_session_id: scope.sessionId }),
  ]);
  expect(before.transcripts.length).toBeGreaterThan(0);
  expect(readStoredState(replacementPath)).toEqual(before);

  let originalMoved = false;
  let replacementMoved = false;
  const mutation = rewind({
    ...scope,
    storePath: database.path,
    entryId: "user-2",
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    // No yield: replace the captured physical file before preparation can continue.
    fs.renameSync(database.path, originalPath);
    originalMoved = true;
    fs.renameSync(replacementPath, database.path);
    replacementMoved = true;
    expect(await mutation).toMatchObject({
      error: {
        message: expect.stringMatching(
          /identity changed|physical file|target changed|database.*(?:changed|replaced)/i,
        ),
      },
    });
  } finally {
    try {
      await mutation;
      await closeOpenClawAgentDatabaseByPathAsync(database.path);
    } finally {
      if (replacementMoved) {
        fs.renameSync(database.path, replacementPath);
      }
      if (originalMoved) {
        fs.renameSync(originalPath, database.path);
      }
    }
  }
  expect(readStoredState(database.path)).toEqual(before);
  expect(readStoredState(replacementPath)).toEqual(before);
});

it("drains fixture resources before retiring native handles and removing the root", async ({
  onTestFinished,
}) => {
  const { env } = await createSession();
  const agentDatabase = openOpenClawAgentDatabase({ agentId, env });
  const stateDatabase = openOpenClawStateDatabase({ env });
  const snapshot = () => [
    agentDatabase.db.isOpen,
    stateDatabase.db.isOpen,
    fs.existsSync(env.OPENCLAW_STATE_DIR),
  ];
  const closingSnapshots: boolean[][] = [];
  registerOpenClawAgentDatabaseAsyncResource({
    agentId,
    path: agentDatabase.path,
    revoke: () => {},
    close: async () => {
      await Promise.resolve();
      closingSnapshots.push(snapshot());
    },
  });

  // Inspect real fixture teardown after both consumer and helper afterEach hooks run.
  onTestFinished(() => {
    expect(closingSnapshots).toEqual([[true, true, true]]);
    expect(snapshot()).toEqual([false, false, false]);
  });
});

it.each(["rewind", "fork"] as const)(
  "rejects %s when the source lifecycle changes in the writer queue",
  async (mode) => {
    const { scope, params } = await createSession();
    const ownerChangeGate = createDeferred();
    const ownerChangeStarted = createDeferred();
    const ownerChange = updateEntry(scope, async () => {
      ownerChangeStarted.resolve();
      await ownerChangeGate.promise;
      return { lifecycleRevision: "replacement-lifecycle-revision" };
    });
    await ownerChangeStarted.promise;

    const targetKey = `${sessionKey}:raced-fork`;
    const mutation = mode === "rewind" ? rewind(params) : fork({ ...params, targetKey });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    ownerChangeGate.resolve();

    await ownerChange;
    await expect(mutation).resolves.toEqual({ status: "conflict" });
    expect(readEntry(scope)).toMatchObject({
      lifecycleRevision: "replacement-lifecycle-revision",
      sessionId: sourceExpectedState.sessionId,
    });
    expect(readEntry({ ...params, sessionKey: targetKey })).toBeUndefined();
    await expect(branches(params)).resolves.toMatchObject({
      status: "ok",
      branches: expect.arrayContaining([
        expect.objectContaining({ active: true, leafEntryId: "assistant-2" }),
      ]),
    });
  },
);

it("rewinds by repointing the active leaf and returns the editor text", async () => {
  const { scope, params } = await createSession();
  const legacyCheckpoints = await retainLegacyCheckpoints(scope);

  const canonicalKey = "agent:main:canonical-message-cut";
  const result = await rewind({
    ...params,
    sessionKey: canonicalKey,
    sessionStoreKey: sessionKey,
  });
  assert(result.status === "created");

  expectEditorResult(result, sessionKey);
  expect(
    readPage(
      { agentId, env: scope.env, sessionId: result.entry.sessionId },
      { maxMessages: 0, offset: 0 },
    ).totalMessages,
  ).toBe(2);
  expect(readEntry(params)?.sessionId).toBe(result.entry.sessionId);
  expect(readEntry({ ...params, sessionKey: canonicalKey })).toBeUndefined();
  expect(readEntry(scope)).toHaveProperty("compactionCheckpoints", legacyCheckpoints);
  expect(result.entry).toMatchObject({
    agentHarnessId: undefined,
    claudeCliSessionId: undefined,
    cliSessionBindings: undefined,
    cliSessionIds: undefined,
    compactionCount: 0,
    transcriptByteCompactionLatch: undefined,
    contextTokens: undefined,
    contextTokensSource: undefined,
    createdVia: "operator",
    createdActor: { type: "human", source: "profile", id: "profile-1" },
    createdAt: 1_000,
    forkSource: { sessionKey: "agent:main:root", sessionId: "root-session" },
    // The rewound session keeps its transcript, so no generation is retired.
    sessionId: "message-cut-source",
  });
  expect(result.entry.previousSessionId).toBeUndefined();
  expect(deliveryContextFromSession(result.entry)).toEqual({
    channel: "telegram",
    to: "chat-123",
    accountId: undefined,
  });
});

it("counts only the selected branch after its last reset", async () => {
  const { scope, params } = await createSession();
  const compact = (id: string, parentId: string) =>
    appendEvent(scope, {
      type: "compaction",
      id,
      parentId,
      firstKeptEntryId: parentId,
      summary: id,
      tokensBefore: 100,
    });
  await compact("before-reset", "assistant-2");
  await appendEvent(scope, { type: "reset", id: "reset", parentId: "before-reset" });
  await compact("retained", "reset");
  await appendMessage(scope, {
    eventId: "edit",
    parentId: "retained",
    message: { role: "user", content: "Edit me" },
  });
  await compact("original-tip", "edit");

  const cut = await rewind({ ...params, entryId: "edit" });
  const restored = await switchBranch({ ...params, leafEntryId: "original-tip" });
  expect([cut, restored]).toMatchObject([
    { status: "created", entry: { compactionCount: 1 } },
    { status: "created", entry: { compactionCount: 2 } },
  ]);
});

it("clears the degraded flag when switching to a clean branch", async () => {
  const { env, scope } = await createSession();
  await seedDegradedCompaction(scope, env.OPENCLAW_STATE_DIR as string);
  expect(readEntry(scope)?.compactionQualityDegraded).toBe(true);

  const away = await switchBranch({
    agentId,
    env,
    sessionKey,
    leafEntryId: "off-path-user",
  });
  assert(away.status === "created", `switch away refused: ${away.status}`);
  expect(away.entry.compactionQualityDegraded).toBeUndefined();
  expect(readEntry(scope)?.compactionQualityDegraded).toBeUndefined();
});

// A fork cut before later compactions must not pay for their summaries: the fork
// read charges only the copied prefix, so nine 1 MiB compactions after the fork
// point cannot trip the 8 MiB navigation budget.
it("forks before many large later compactions without charging them to the read budget", async () => {
  const { env, scope, params } = await createSession();
  await seedLargeLaterCompactions(scope, env.OPENCLAW_STATE_DIR as string);

  const result = await fork({
    ...params,
    sessionKey: "agent:main:canonical-message-cut",
    sessionStoreKey: sessionKey,
    targetKey: "agent:main:dashboard:message-cut-large-later-fork",
    entryId: "user-2",
  });
  assert(result.status === "created", `fork refused: ${result.status}`);
  expect(result.entry.compactionQualityDegraded).toBeUndefined();
});

// An ordinary rewind answers from the active-path projection: the canonical
// navigation scan (identity_count) must not run for a target already on the
// active path with no later reset, however long the stored transcript is.
it("rewinds a long transcript without scanning its navigation", async () => {
  const { env, scope, params } = await createSession();
  await seedDegradedCompaction(scope, env.OPENCLAW_STATE_DIR as string);
  await seedLongOffPathBranch(scope, env.OPENCLAW_STATE_DIR as string);
  const database = openOpenClawAgentDatabase({ agentId, env });
  const entry = readEntry(scope);
  assert(entry);

  const sql = observeHostDataSql();
  try {
    const precheck = refuseInPlaceSessionMessageCutInDatabase(database, scope.sessionId, entry, {
      canonicalSourceKey: sessionKey,
      sourceKey: sessionKey,
      targetKey: sessionKey,
      entryId: "user-2",
      mode: "rewind",
      expectedState: sourceExpectedState,
    });
    expect(precheck).toBeUndefined();
    expect(sql.queries.filter((query) => query.includes("identity_count"))).toEqual([]);
  } finally {
    sql.restore();
  }

  // The indexed path still answers the degradation question: the flag clears.
  const result = await rewind(params);
  assert(result.status === "created", `rewind refused: ${result.status}`);
  expect(result.entry.compactionQualityDegraded).toBeUndefined();
});

it("renders compaction status for the selected history after rewind, switch and fork", async () => {
  const { env, scope, params } = await createSession();
  await seedDegradedCompaction(scope, env.OPENCLAW_STATE_DIR as string);
  expect(statusCompactionLine(readEntry(scope))).toBe("2 · degraded history (details may be lost)");

  const rewound = await rewind(params);
  assert(rewound.status === "created", `rewind refused: ${rewound.status}`);
  expect(statusCompactionLine(readEntry(scope))).toBeNull();

  const back = await switchBranch({ agentId, env, sessionKey, leafEntryId: "assistant-3" });
  assert(back.status === "created", `switch back refused: ${back.status}`);
  expect(statusCompactionLine(readEntry(scope))).toBe("1 · degraded history (details may be lost)");

  const cleanFork = await fork({
    ...params,
    sessionKey: "agent:main:canonical-message-cut",
    sessionStoreKey: sessionKey,
    targetKey: "agent:main:dashboard:message-cut-proof-clean-fork",
    entryId: "user-2",
  });
  assert(cleanFork.status === "created", `clean fork refused: ${cleanFork.status}`);
  expect(statusCompactionLine(readEntry({ ...params, sessionKey: cleanFork.key }))).toBeNull();

  const degradedFork = await fork({
    ...params,
    sessionKey: "agent:main:canonical-message-cut",
    sessionStoreKey: sessionKey,
    targetKey: "agent:main:dashboard:message-cut-proof-degraded-fork",
    entryId: "user-3",
  });
  assert(degradedFork.status === "created", `degraded fork refused: ${degradedFork.status}`);
  expect(statusCompactionLine(readEntry({ ...params, sessionKey: degradedFork.key }))).toBe(
    "0 · degraded history (details may be lost)",
  );
});

// Canonical navigation is neither the raw parent chain nor raw child links, and a
// control resolves in file order: a side cursor re-parents u2 onto a1 ([u1,a1,u2,a2],
// not [u1,s,u2,a2]); a parentless u2 continues a1, so a1 is not a tip; after a reset
// a1 predates the boundary, so a control targeting it is rewritten onto the current
// leaf. Selecting a1 refuses, and the projection keeps agreeing with a full rebuild.
it.each(["parentless", "side-cursor", "reset-boundary"] as const)(
  "keeps canonical navigation for a %s history",
  async (kind) => {
    const { env, scope, key, sessionId, revision, stateDir, canonical } =
      await seedLegacyNavigation(kind);
    expect(await switchBranch({ agentId, env, sessionKey: key, leafEntryId: "a1" })).toEqual({
      status: "not-branch-tip",
    });

    const rewound = await rewind(
      { agentId, env, sessionKey: key, entryId: "u2" },
      { sessionId, lifecycleRevision: revision },
    );

    assert(rewound.status === "created", `rewind refused: ${rewound.status}`);
    expect(activeMessageIds(scope)).toEqual(kind === "reset-boundary" ? ["b1"] : ["u1", "a1"]);
    if (kind === "side-cursor") {
      // Switching back must publish what a full canonical rebuild publishes.
      const switched = await switchBranch({ agentId, env, sessionKey: key, leafEntryId: "a2" });
      assert(switched.status === "created", `switch refused: ${switched.status}`);
      await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
      expect(activeMessageIds(scope)).toEqual(canonical);
    }
  },
);

// A rewind repoints incrementally, so oversized history must not send readers
// through a full rebuild (which failed reads with "rebuilding"); the repoint also
// refuses by retained bytes, so a large branch never materializes in the worker.
it("repoints oversized history without hydrating it in one transaction", async () => {
  const { env, scope, params } = await createSession();
  // An oversized stored user turn: navigation never decodes it; the editor read
  // refuses it by budget.
  await appendMessage(scope, {
    eventId: "oversized-branch-tip",
    parentId: "off-path-user",
    message: { role: "user", content: "x".repeat(SESSION_MESSAGE_CUT_MAX_BYTES) },
    now: Date.parse("2026-07-18T02:00:00.000Z"),
  });

  // The append made the oversized row the active leaf; leave it, then select it so
  // the repoint must plan that branch back onto the active path.
  const select = (leafEntryId: string) => switchBranch({ agentId, env, sessionKey, leafEntryId });
  const stateDir = env.OPENCLAW_STATE_DIR as string;
  expect(await select("assistant-2")).toMatchObject({ status: "created" });
  const rewound = await rewind({ ...params, entryId: "user-2" });
  assert(rewound.status === "created", `rewind refused: ${rewound.status}`);
  const target = { agentId, env, sessionId: rewound.entry.sessionId };
  expect(readPage(target, { maxMessages: 0, offset: 0 }).totalMessages).toBe(2);
  expect(await select("assistant-2")).toMatchObject({ status: "created" });
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
  // A switch needs navigation facts only, so it succeeds over the oversized row,
  // and only a rewind reads that payload, after validating the selection.
  expect(await select("oversized-branch-tip")).toMatchObject({ status: "created" });
  await waitForSessionTranscriptIndexReconcilesInStateDir(stateDir);
  expect(activeMessageIds(scope)).toEqual(["user-1", "off-path-user", "oversized-branch-tip"]);
  await expect(rewind({ ...params, entryId: "oversized-branch-tip" })).rejects.toThrow(
    /read budget/,
  );
});

it("switches to history with an oversized compaction whose stored byte count is missing", async () => {
  const { env, scope } = await createSession();
  const now = Date.parse("2026-07-18T02:00:00.000Z");
  await appendEvent(scope, {
    type: "compaction",
    id: "oversized-compaction",
    parentId: "off-path-user",
    timestamp: new Date(now).toISOString(),
    summary: "x".repeat(SESSION_MESSAGE_CUT_MAX_BYTES),
    details: { readFiles: [], modifiedFiles: [], qualityDegraded: true },
  });
  await appendMessage(scope, {
    eventId: "after-oversized-compaction",
    parentId: "oversized-compaction",
    message: { role: "assistant", content: "retained answer" },
    now: now + 1_000,
  });
  runOpenClawAgentWriteTransaction(
    ({ db }) =>
      db
        .prepare(
          "UPDATE transcript_events SET event_utf8_bytes = NULL WHERE session_id = ? AND json_extract(event_json, '$.id') = ?",
        )
        .run(scope.sessionId, "oversized-compaction"),
    toDatabaseOptions(resolveSqliteScope(scope)),
  );
  const select = (leafEntryId: string) => switchBranch({ agentId, env, sessionKey, leafEntryId });
  expect(await select("assistant-2")).toMatchObject({ status: "created" });
  expect(await select("after-oversized-compaction")).toMatchObject({
    status: "created",
    entry: { compactionQualityDegraded: undefined },
  });
});

// The lifecycle revision is the fence that retires a live writer holding pre-rewind
// state: without it an owner-fenced append resurrects the branch the cut left.
it("fences a live writer that holds the pre-rewind incarnation", async () => {
  const { scope, params } = await createSession();
  const before = readEntry(scope);
  assert(before);
  // Captured by a live SessionManager before the cut.
  const staleOwner = { lifecycleRevision: before.lifecycleRevision };
  const result = await rewind(params);
  assert(result.status === "created");
  expect(result.entry.sessionId).toBe(scope.sessionId);
  expect(result.entry.lifecycleRevision).not.toBe(before.lifecycleRevision);

  await expect(
    appendMessage(
      { ...scope, expectedOwner: staleOwner },
      {
        eventId: "stale-assistant",
        message: { role: "assistant", content: "resurrected tail" },
        parentId: "assistant-2",
      },
    ),
  ).rejects.toThrow("session writer claim changed before transcript persistence");

  // The repoint survives and the stale event never reached the transcript.
  expect(activeMessageIds(scope)).toEqual(["user-1", "assistant-1"]);
});

it("forks an exact active-path prefix without changing the source", async () => {
  const { scope, params } = await createSession();
  const legacyCheckpoints = await retainLegacyCheckpoints(scope);
  const canonicalSourceKey = "agent:main:canonical-message-cut-source";
  const targetKey = "agent:main:dashboard:message-cut-fork";
  recordSessionParticipant(scope, {
    identity: { type: "profile", id: "source-person" },
    promptedAt: 7,
  });

  const sql = observeHostDataSql();
  let result;
  try {
    result = await fork({
      ...params,
      sessionKey: canonicalSourceKey,
      sessionStoreKey: sessionKey,
      targetKey,
    });
    expect(sql.queries).toEqual([]);
  } finally {
    sql.restore();
  }

  expectEditorResult(result, targetKey);
  assert(result.status === "created");
  const forkEvents = await readEvents({
    ...scope,
    sessionId: result.entry.sessionId,
    sessionKey: targetKey,
  });
  expect(forkEvents[0]).toMatchObject({ type: "session", version: 3 });
  expect(
    forkEvents.flatMap((event) =>
      event && typeof event === "object" && "id" in event ? [event.id] : [],
    ),
  ).toEqual([result.entry.sessionId, "user-1", "assistant-1"]);
  expect(readEntry(scope)?.sessionId).toBe(scope.sessionId);
  expect(readEntry(scope)).toHaveProperty("compactionCheckpoints", legacyCheckpoints);
  expect(readEntry({ ...params, sessionKey: targetKey })).not.toHaveProperty(
    "compactionCheckpoints",
  );
  const participants = participantsFor(scope);
  expect(participants.get(targetKey)).toBeUndefined();
  expect(participants.get(sessionKey)).toEqual([
    {
      identity: { type: "profile", id: "source-person" },
      contributionCount: 1,
      firstPromptedAt: 7,
      lastPromptedAt: 7,
    },
  ]);
  expect(result.entry.lifecycleRevision).not.toBe("source-lifecycle-revision");
  expect(deliveryContextFromSession(result.entry)).toBeUndefined();
  expect(result.entry.forkedFromParent).toBeUndefined();
  expect(result.entry.createdVia).toBeUndefined();
  expect(result.entry.createdActor).toBeUndefined();
  expect(result.entry.createdAt).toBeUndefined();
  expect((result.entry as InternalSessionEntry).lifecycleRunId).toBeUndefined();
  expect((result.entry as InternalSessionEntry).lastRunId).toBeUndefined();
  expect(result.entry.cliSessionBindings).toBeUndefined();
  expect(result.entry.previousSessionId).toBeUndefined();
  // The copied prefix keeps the parent's CLI account record under the child's id.
  expect(readEntry({ ...params, sessionKey: targetKey })?.cliHistoryBoundary).toEqual({
    version: 1,
    sessionId: result.entry.sessionId,
    state: "known",
    authFingerprint: "a".repeat(64),
  });
  expect(result.entry).toMatchObject({
    parentSessionKey: canonicalSourceKey,
    modelOverride: "gpt-5",
    modelOverrideSource: "user",
    providerOverride: "openai",
  });
  expect(result.entry.forkSource).toEqual({
    sessionKey: canonicalSourceKey,
    sessionId: "message-cut-source",
    entryId: "user-2",
  });
  expect(readEntry(scope)?.lifecycleRevision).toBe("source-lifecycle-revision");
});

it("refuses an oversized history row without changing the session or losing the worker", async () => {
  const { scope, params } = await createSession();
  await appendEvent(scope, {
    type: "custom",
    id: "huge",
    parentId: "assistant-2",
    data: "x".repeat(8 * 1024 * 1024),
  });
  const before = readEntry(scope);
  // Fork is the only cut that still copies history, so the read budget guards it.
  await expect(
    fork({ ...params, targetKey: "agent:main:dashboard:message-cut-oversized" }),
  ).rejects.toBeInstanceOf(SqliteJsonlReadBudgetExceededError);
  expect(readEntry(scope)).toEqual(before);
  await updateEntry(scope, (entry) => ({ ...entry, label: "still writable" }));
  expect(readEntry(scope)?.label).toBe("still writable");
  // An in-place rewind never reads the oversized row, so no budget applies.
  const rewound = await rewind(params);
  expect(rewound.status).toBe("created");
});

it("forks a Shared parent's history into a source-bound child without visual defaults", async () => {
  const { scope, params } = await createSession();
  await updateEntry(scope, (entry) => ({ ...entry, visibility: "shared" }));
  setRuntimeConfigSnapshot({ session: { sharing: { accessPolicy: { default: "creator" } } } });
  const targetKey = "agent:main:fork:private-history-child";
  const forked = await fork({ ...params, targetKey }, sourceExpectedState);
  expect(forked).toMatchObject({ status: "created" });
  expect(readEntry({ ...scope, sessionKey: targetKey })).toMatchObject({
    access: { mode: "source" },
  });
  expect(readEntry(scope)).toMatchObject({ visibility: "shared" });
});

it.each<{
  name: string;
  access?: InternalSessionEntry["access"];
  visibility: "shared" | "draft";
  privateChild: boolean;
}>([
  { name: "legacy", access: undefined, visibility: "shared", privateChild: false },
  {
    name: "unrestricted",
    access: { mode: "unrestricted" },
    visibility: "shared",
    privateChild: false,
  },
  { name: "creator", access: { mode: "creator" }, visibility: "shared", privateChild: true },
  { name: "source", access: { mode: "source" }, visibility: "shared", privateChild: true },
  {
    name: "audience",
    access: { mode: "audience", profileIds: ["selected"] },
    visibility: "shared",
    privateChild: true,
  },
  {
    name: "draft-unrestricted",
    access: { mode: "unrestricted" },
    visibility: "draft",
    privateChild: true,
  },
])(
  "message fork preserves the $name source confidentiality contract",
  async ({ name, access, visibility, privateChild }) => {
    const { scope, params } = await createSession({ access, visibility });
    const original = readEntry(scope);
    const sourceEvents = await readEvents(scope);
    const targetKey = `agent:main:fork:access-${name}`;
    const forked = await fork({ ...params, targetKey }, sourceExpectedState);
    assert(forked.status === "created");
    const child = readEntry({ ...scope, sessionKey: targetKey });
    assert(child);
    if (privateChild) {
      expect(child.access).toEqual({ mode: "creator" });
    } else {
      expect(child.access).toBeUndefined();
      expect(canReadSessionAccess({}, targetKey, child, () => false)).toBe(true);
    }
    if (visibility === "draft") {
      expect(child.visibility).toBe("draft");
    }
    expect(readEntry(scope)).toEqual(original);
    expect(await readEvents(scope)).toEqual(sourceEvents);
  },
);

it("reads pre-ACL stored history without rewriting its metadata when source policy is toggled", async () => {
  const { scope } = await createSession();
  const before = readEntry(scope);
  assert(before);
  expect(before).not.toHaveProperty("access");
  const events = await readEvents(scope);
  expect(events[0]).toMatchObject({ type: "session", version: 3 });
  for (const enabled of [false, true, false]) {
    const cfg = enabled
      ? { session: { sharing: { accessPolicy: { default: "creator" as const } } } }
      : {};
    setRuntimeConfigSnapshot(cfg);
    const stored = readEntry(scope);
    assert(stored);
    expect(canReadSessionAccess(cfg, scope.sessionKey, stored, () => false)).toBe(true);
    expect(canReadSessionAccess(cfg, scope.sessionKey, stored, () => true)).toBe(true);
    expect(stored).toEqual(before);
    expect(await readEvents(scope)).toEqual(events);
  }
});
