import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, test, vi } from "vitest";
import type { SessionsCompanionStateResult } from "../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import { AgentHarnessSessionCleanupError } from "../agents/harness/errors.js";
import { listRegisteredAgentHarnesses, registerAgentHarness } from "../agents/harness/registry.js";
import { restoreRegisteredAgentHarnesses } from "../agents/harness/registry.test-support.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import {
  resolveDefaultSessionStorePath,
  resolveSessionStorePathCore,
} from "../config/sessions/paths.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import * as sessionArchiveStore from "../config/sessions/session-accessor.sqlite-archive-store.js";
import * as sessionArchive from "../config/sessions/session-accessor.sqlite-archive.js";
import * as sqliteScope from "../config/sessions/session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { resolveDeletedSessionStateKey } from "../config/sessions/session-deleted-state-key.js";
import * as deletedSessionState from "../config/sessions/session-deleted-state.js";
import * as sessionEntryRead from "../config/sessions/session-entry-read-runtime.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import * as operationAdmission from "../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import {
  emitSessionIdentityMutation,
  onSessionIdentityMutation,
  type SessionIdentityMutation,
} from "../sessions/session-lifecycle-events.js";
import * as agentDb from "../state/openclaw-agent-db.js";
import * as stateDb from "../state/openclaw-state-db.js";
import * as repositoryWorkspaces from "../state/session-repository-workspaces.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { disposeSessionReadContexts } from "./server-methods/sessions-read-cache.test-support.js";
import { runGatewaySessionStartupMaintenance } from "./server-startup-session-migration.js";
import { loadGatewayWorkerEnvironmentStartupState } from "./server-worker-environment-startup.js";
import {
  companionRuntimeConfig,
  observeCompanionCleanup,
  publishCompanionRuntime,
} from "./session-companion-runtime.test-support.js";
import { createSessionCompanion, type SessionCompanionService } from "./session-companion.js";
import { writeSessionStore } from "./test-helpers.js";
import { getGatewayTestHoistedState, testState } from "./test-helpers.runtime-state.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  seedLinearSessionTranscript,
  sessionStoreEntry,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";
const runLoop = vi.hoisted(() =>
  vi.fn<
    (typeof import("../agents/embedded-agent-runner/run-loop.js"))["runPreparedEmbeddedLoop"]
  >(),
);
// mock-isolation: Retain native companion/session preparation; stop before provider I/O.
vi.mock("../agents/embedded-agent-runner/run-loop.js", () => ({
  runPreparedEmbeddedLoop: runLoop,
}));

function afterSessionStateMaterialization(after: () => void | Promise<void>) {
  const materialize = sessionArchive.materializeSessionStateDeletePlans;
  vi.spyOn(sessionArchive, "materializeSessionStateDeletePlans").mockImplementation(
    async (...args) => {
      const result = await materialize(...args);
      await after();
      return result;
    },
  );
}

const {
  createSessionStoreDir,
  createConfiguredGlobalAgentSessionStore,
  resetConfiguredGlobalAgentSessionStore,
} = setupGatewaySessionsHandlerTestHarness();
const companions = new Set<SessionCompanionService>();
const cleanups: Array<() => void | Promise<void>> = [];

async function createStoredSession(
  sessionId = "lifecycle-session",
  entry: Parameters<typeof sessionStoreEntry>[1] = {},
  sessionKey = "agent:main:lifecycle-session",
) {
  const { storePath } = await createSessionStoreDir();
  await writeSessionStore({ entries: { [sessionKey]: sessionStoreEntry(sessionId, entry) } });
  return { sessionKey, sessionId, storePath };
}

async function deleteSession(sessionKey: string, options?: Parameters<typeof directSessionReq>[2]) {
  const response = await directSessionReq("sessions.delete", { key: sessionKey }, options);
  expect(response).toMatchObject({ ok: true, payload: { deleted: true } });
}

afterEach(async () => {
  for (const companion of companions) {
    companion.dispose();
  }
  companions.clear();
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  await disposeSessionReadContexts();
  vi.restoreAllMocks();
  await agentDb.closeOpenClawAgentDatabasesAsync();
  agentDb.closeOpenClawAgentDatabasesForTest();
  await stateDb.closeOpenClawStateDatabaseAsync();
  stateDb.closeOpenClawStateDatabaseForTest();
});

test.each(["sessions.reset", "sessions.delete"] as const)(
  "%s preserves the session generation until mandatory native cleanup succeeds",
  async (method) => {
    const { storePath, sessionKey, sessionId } = await createStoredSession(
      "mandatory-cleanup-session",
      { lifecycleRevision: "before-cleanup" },
      "agent:main:dashboard:mandatory-cleanup",
    );
    const before = loadSessionEntry({ sessionKey, storePath });
    const registeredHarnesses = listRegisteredAgentHarnesses();
    cleanups.push(() => restoreRegisteredAgentHarnesses(registeredHarnesses));
    const cleanupFailure = new AgentHarnessSessionCleanupError("Native session is still active");
    let cleanupBlocked = true;
    registerAgentHarness({
      id: "mandatory-cleanup-fixture",
      label: "Mandatory cleanup fixture",
      supports: () => ({ supported: false }),
      runAttempt: async () => {
        throw new Error("not used");
      },
      reset: async (input) => {
        expect(input.sessionId).toBe(sessionId);
        if (cleanupBlocked) {
          throw cleanupFailure;
        }
      },
    });
    await expect(directSessionReq(method, { key: sessionKey })).rejects.toThrow(cleanupFailure);
    expect(loadSessionEntry({ sessionKey, storePath })).toEqual(before);

    cleanupBlocked = false;
    const retried = await directSessionReq(method, { key: sessionKey });
    expect(retried.ok, JSON.stringify(retried.error)).toBe(true);
    const after = loadSessionEntry({ sessionKey, storePath });
    if (method === "sessions.delete") {
      expect(retried.payload).toMatchObject({ deleted: true });
      expect(after).toBeUndefined();
    } else {
      expect(after?.lifecycleRevision).toEqual(expect.any(String));
      expect(after?.lifecycleRevision).not.toBe(before?.lifecycleRevision);
    }
  },
);

test("permanent purge removes indexed history without deleting a same-key successor", async () => {
  const { sessionKey, sessionId, storePath } = await createStoredSession();
  const query = "PurgeIndexNeedle";
  await seedLinearSessionTranscript({ sessionKey, sessionId, storePath, contents: [query] });
  const databasePath = resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path;
  if (!databasePath) {
    throw new Error("Purge fixture has no physical agent database");
  }
  using database = new DatabaseSync(databasePath, { readOnly: true });
  const matches = database.prepare(
    "SELECT session_id FROM session_transcript_fts WHERE session_id = ? AND session_transcript_fts MATCH ?",
  );
  const search = () => directSessionReq("sessions.search", { query, sessionKeys: [sessionKey] });
  expect(matches.all(sessionId, query)).toEqual([{ session_id: sessionId }]);
  expect(await search()).toMatchObject({
    ok: true,
    payload: { results: [{ sessionKey, sessionId }] },
  });
  const params = { key: sessionKey, purge: true, expectedSessionId: sessionId };
  for (const rejected of [
    { key: sessionKey, purge: true },
    { ...params, expectedSessionId: null },
    { ...params, expectedSessionId: "replaced-session" },
    { ...params, deleteTranscript: false },
    { ...params, deleteTranscript: true },
  ]) {
    expect(await directSessionReq("sessions.delete", rejected)).toMatchObject({ ok: false });
    expect(loadSessionEntry({ sessionKey, storePath })?.sessionId).toBe(sessionId);
  }
  const response = await directSessionReq("sessions.delete", params);
  expect(response).toMatchObject({
    ok: true,
    payload: { deleted: true, archived: [], purgeStatus: "purged" },
  });
  expect(loadSessionEntry({ sessionKey, storePath })).toBeUndefined();
  expect(matches.all(sessionId, query)).toEqual([]);
  expect(await search()).toMatchObject({ ok: true, payload: { results: [] } });
  expect(await directSessionReq("sessions.delete", params)).toMatchObject({
    ok: true,
    payload: { deleted: false, archived: [], purgeStatus: "already-absent" },
  });
  const successor = sessionStoreEntry("successor-generation");
  replaceSessionEntrySync({ sessionKey, storePath }, successor);
  expect(await directSessionReq("sessions.delete", params)).toMatchObject({
    ok: false,
    error: { details: { reason: "session-changed" } },
  });
  expect(loadSessionEntry({ sessionKey, storePath })?.sessionId).toBe(successor.sessionId);
});

async function createLongStoredSession(stored?: Awaited<ReturnType<typeof createStoredSession>>) {
  const { sessionKey, sessionId, storePath } = stored ?? (await createStoredSession());
  const query = "LongPurgeNeedle";
  await replaceTranscriptEvents({ sessionKey, sessionId, storePath }, [
    { type: "session", id: sessionId },
    ...Array.from({ length: 1_500 }, (_, index) => ({
      type: "message" as const,
      id: `event-${index}`,
      parentId: index === 0 ? null : `event-${index - 1}`,
      message: { role: "user", content: `${query} ${index}`, timestamp: index + 1 },
    })),
  ]);
  const databasePath = resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path;
  if (!databasePath) {
    throw new Error("Long purge fixture has no physical agent database");
  }
  await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: databasePath });
  const database = new DatabaseSync(databasePath, { readOnly: true });
  cleanups.push(() => database.close());
  const counts = database
    .prepare(
      `SELECT m.name AS name FROM sqlite_schema m JOIN pragma_table_info(m.name) c
       WHERE m.type = 'table' AND c.name = 'session_id' AND m.sql NOT LIKE 'CREATE VIRTUAL%'`,
    )
    .all()
    .map((row) => {
      const name = String(row.name);
      const statement = database.prepare(
        `SELECT count(*) AS count FROM "${name}" WHERE session_id = ?`,
      );
      return { name, statement };
    });
  const remaining = () =>
    Object.fromEntries(
      counts.flatMap(({ name, statement }) => {
        const count = Number(statement.get(sessionId)?.count);
        return count > 0 ? [[name, count]] : [];
      }),
    );
  const hiddenNodes = () =>
    database
      .prepare("SELECT session_key FROM session_nodes WHERE session_key LIKE ?")
      .all("%:deleted-state:%");
  expect(remaining()).toMatchObject({
    session_transcript_fts_rows: 1_500,
    session_transcript_active_events: 1_500,
    transcript_events: 1_501,
  });
  const purge = (expectedSessionId = sessionId) =>
    directSessionReq("sessions.delete", { key: sessionKey, purge: true, expectedSessionId });
  const search = () => directSessionReq("sessions.search", { query });
  return {
    databasePath,
    hiddenNodes,
    purge,
    remaining,
    search,
    sessionId,
    sessionKey,
    storePath,
  };
}

test("permanent purge of a long chat saves other chats before every row is gone", async () => {
  const { hiddenNodes, purge, remaining, storePath } = await createLongStoredSession();
  const remainingRows = () => Object.values(remaining()).reduce((sum, count) => sum + count, 0);
  const initialRows = remainingRows();
  const purging = purge();
  const observed: number[] = [];
  let settled: boolean;
  do {
    const saving = upsertSessionEntryCore(
      { sessionKey: "agent:main:neighbor", storePath },
      { sessionId: "neighbor", updatedAt: observed.length + 1 },
    );
    settled = await Promise.race([purging.then(() => true), saving.then(() => false)]);
    await saving;
    observed.push(remainingRows());
  } while (!settled);
  expect(await purging).toMatchObject({ ok: true, payload: { purgeStatus: "purged" } });
  expect(observed.some((count) => count > 0 && count < initialRows)).toBe(true);
  expect(remaining()).toEqual({});
  expect(hiddenNodes()).toEqual([]);
});

test("slow writes do not shrink the removal of a long chat to single rows", async () => {
  const { purge, remaining } = await createLongStoredSession();
  const write = sqliteScope.runExclusiveSqliteSessionWrite;
  let batches = 0;
  vi.spyOn(sqliteScope, "runExclusiveSqliteSessionWrite").mockImplementation(async (...args) => {
    const result = await write(...args);
    if (args[2] !== "session.deleted-state.sweep") {
      return result;
    }
    batches += 1;
    return Object.assign({}, result, { elapsedMs: 1_000 });
  });
  expect(await purge()).toMatchObject({ ok: true, payload: { purgeStatus: "purged" } });
  expect(remaining()).toEqual({});
  expect(batches).toBeGreaterThan(1);
  expect(batches).toBeLessThan(50);
});

test("deleting a long archived chat replies before its history is gone", async () => {
  const { hiddenNodes, remaining, sessionId, sessionKey, storePath } =
    await createLongStoredSession();
  expect(
    await directSessionReq("sessions.patch", {
      key: sessionKey,
      archived: true,
      expectedSessionId: sessionId,
    }),
  ).toMatchObject({ ok: true });
  const finish = deletedSessionState.finishDeletedSessionState;
  const started = Promise.withResolvers<void>();
  let cleanup: ReturnType<typeof finish> | undefined;
  vi.spyOn(deletedSessionState, "finishDeletedSessionState").mockImplementationOnce((...args) => {
    cleanup = started.promise.then(() => finish(...args));
    return cleanup;
  });

  expect(
    await directSessionReq("sessions.delete", {
      key: sessionKey,
      archivedOnly: true,
      deleteTranscript: true,
    }),
  ).toMatchObject({ ok: true, payload: { deleted: true } });
  expect(loadSessionEntry({ sessionKey, storePath })).toBeUndefined();
  expect(remaining().transcript_events).toBe(1_501);
  await expect(
    upsertSessionEntryCore({ sessionKey, storePath }, { sessionId, updatedAt: 1 }),
  ).rejects.toThrow("history is still being removed");

  started.resolve();
  await cleanup;
  expect(remaining()).toEqual({ session_transcript_archives: 1 });
  expect(hiddenNodes()).toEqual([]);
  await upsertSessionEntryCore({ sessionKey, storePath }, { sessionId, updatedAt: 2 });
  expect(loadSessionEntry({ sessionKey, storePath })?.sessionId).toBe(sessionId);
});

test.each(["absent", "replaced"] as const)(
  "repeating an interrupted purge removes the rest of a long chat when its key is %s",
  async (state) => {
    const { hiddenNodes, purge, remaining, sessionKey, storePath } =
      await createLongStoredSession();
    vi.spyOn(deletedSessionState, "finishDeletedSessionState")
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("interrupted"));
    expect(await purge()).toMatchObject({ ok: false });
    expect(remaining().transcript_events).toBe(1_501);
    if (state === "replaced") {
      await upsertSessionEntryCore(
        { sessionKey, storePath },
        { sessionId: "replacement", updatedAt: 1 },
      );
    }

    expect(await purge()).toMatchObject(
      state === "absent"
        ? { ok: true, payload: { purgeStatus: "already-absent" } }
        : { ok: false, error: { details: { reason: "session-changed" } } },
    );
    expect(remaining()).toEqual({});
    expect(hiddenNodes()).toEqual([]);
    expect(loadSessionEntry({ sessionKey, storePath })?.sessionId).toBe(
      state === "absent" ? undefined : "replacement",
    );
  },
);

test("repeating an interrupted purge removes a long history from an earlier session", async () => {
  const { hiddenNodes, purge, remaining, sessionKey, storePath } = await createLongStoredSession();
  await upsertSessionEntryCore({ sessionKey, storePath }, { sessionId: "current", updatedAt: 1 });
  vi.spyOn(deletedSessionState, "finishDeletedSessionState").mockImplementation(
    async (_options, params) => {
      if (params?.sessionId) {
        throw new Error("interrupted");
      }
      return false;
    },
  );
  expect(await purge("current")).toMatchObject({ ok: false });
  expect(remaining().transcript_events).toBe(1_501);

  vi.restoreAllMocks();
  expect(await purge("current")).toMatchObject({
    ok: true,
    payload: { purgeStatus: "already-absent" },
  });
  expect(remaining()).toEqual({});
  expect(hiddenNodes()).toEqual([]);
});

test("repeating an interrupted purge finishes in the store that held the long chat", async () => {
  const { dir } = await createSessionStoreDir();
  const configured = path.join(dir, "agents", "{agentId}", "sessions", "sessions.json");
  testState.sessionStorePath = configured;
  await writeSessionStore({
    storePath: configured.replace("{agentId}", "main"),
    entries: { "agent:main:other": sessionStoreEntry("other") },
  });
  const stored = {
    sessionKey: "agent:main:second-store",
    sessionId: "second-store-session",
    storePath: resolveDefaultSessionStorePath("main"),
  };
  await upsertSessionEntryCore(stored, sessionStoreEntry(stored.sessionId));
  const { hiddenNodes, purge, remaining } = await createLongStoredSession(stored);
  const interrupted = vi
    .spyOn(deletedSessionState, "finishDeletedSessionState")
    .mockImplementation(async (_options, params) => {
      if (params?.sessionId) {
        throw new Error("interrupted");
      }
      return false;
    });
  expect(await purge()).toMatchObject({ ok: false });
  expect(remaining().transcript_events).toBe(1_501);

  interrupted.mockRestore();
  expect(await purge()).toMatchObject({
    ok: true,
    payload: { purgeStatus: "already-absent" },
  });
  expect(remaining()).toEqual({});
  expect(hiddenNodes()).toEqual([]);
});

test("repeating an interrupted purge finishes a side chat stored with another agent", async () => {
  const stores = await createConfiguredGlobalAgentSessionStore();
  cleanups.push(() => resetConfiguredGlobalAgentSessionStore(stores));
  const mainChat = "agent:work:dashboard:main-chat";
  await writeSessionStore({
    agentId: "work",
    storePath: stores.workStorePath,
    entries: { [mainChat]: sessionStoreEntry("main-chat") },
  });
  const sideChat = {
    sessionKey: "agent:main:dashboard:side-chat",
    sessionId: "side-chat",
    storePath: stores.mainStorePath,
  };
  await upsertSessionEntryCore(
    sideChat,
    sessionStoreEntry(sideChat.sessionId, {
      parentSessionKey: mainChat,
      createdSurface: "side-chat",
    }),
  );
  const { hiddenNodes, remaining } = await createLongStoredSession(sideChat);
  const secondSideChat = {
    sessionKey: "agent:main:dashboard:side-chat-two",
    sessionId: "side-chat-two",
    storePath: stores.mainStorePath,
  };
  await upsertSessionEntryCore(
    secondSideChat,
    sessionStoreEntry(secondSideChat.sessionId, {
      parentSessionKey: mainChat,
      createdSurface: "side-chat",
    }),
  );
  const purge = () =>
    directSessionReq("sessions.delete", {
      key: mainChat,
      purge: true,
      expectedSessionId: "main-chat",
    });
  const finish = deletedSessionState.finishDeletedSessionState;
  let failing = false;
  const interrupted = vi
    .spyOn(deletedSessionState, "finishDeletedSessionState")
    .mockImplementation(async (options, params) => {
      failing ||= params?.sessionId === sideChat.sessionId;
      if (failing && options.agentId === "main") {
        throw new Error("interrupted");
      }
      return finish(options, params);
    });
  expect(await purge()).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(loadSessionEntry(sideChat)).toBeUndefined();
  expect(await purge()).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(remaining().transcript_events).toBe(1_501);

  interrupted.mockRestore();
  expect(await purge()).toMatchObject({ ok: true, payload: { purgeStatus: "purged" } });
  expect(loadSessionEntry(secondSideChat)).toBeUndefined();
  expect(remaining()).toEqual({});
  expect(hiddenNodes()).toEqual([]);
});

test("a side chat moved out while its main chat is being deleted is kept", async () => {
  const { storePath } = await createSessionStoreDir();
  const mainChat = { sessionKey: "agent:main:dashboard:main-chat", storePath };
  const sideChat = { sessionKey: "agent:main:dashboard:side-chat", storePath };
  await writeSessionStore({
    entries: {
      [mainChat.sessionKey]: sessionStoreEntry("main-chat"),
      [sideChat.sessionKey]: sessionStoreEntry("side-chat", {
        parentSessionKey: mainChat.sessionKey,
        createdSurface: "side-chat",
      }),
    },
  });
  let moved = false;
  const readEntry = sessionEntryRead.readSessionEntryReadOnlyInWorker;
  vi.spyOn(sessionEntryRead, "readSessionEntryReadOnlyInWorker").mockImplementation(
    async (scope) => {
      const current = await readEntry(scope);
      if (!moved && scope.sessionKey === sideChat.sessionKey) {
        moved = true;
        const { createdSurface: _sideChat, ...entry } = loadSessionEntry(sideChat)!;
        replaceSessionEntrySync(sideChat, { ...entry, sidebarRoot: true });
      }
      return current;
    },
  );
  const remove = () =>
    directSessionReq("sessions.delete", {
      key: mainChat.sessionKey,
      expectedSessionId: "main-chat",
    });
  expect(await remove()).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(moved).toBe(true);
  expect(loadSessionEntry(mainChat)?.sessionId).toBe("main-chat");
  expect(await remove()).toMatchObject({ ok: true, payload: { deleted: true } });
  expect(loadSessionEntry(sideChat)).toMatchObject({ sessionId: "side-chat", sidebarRoot: true });
});

function restartWithDatabase(databasePath: string, log = { info: vi.fn(), warn: vi.fn() }) {
  return runGatewaySessionStartupMaintenance({
    databases: [
      {
        database: { agentId: "main", path: databasePath },
        assertCurrent: () => {},
        backfillSource: { assertCurrent: () => {}, readCustody: [] },
      },
    ],
    log,
  });
}

test.each([
  "agent:main:discord:group:family",
  "agent:main:discord:group:internal-session-effects:deleted-state:family",
  `agent:main:discord:group:internal-session-effects:deleted-state:${"a".repeat(32)}`,
])("Gateway startup keeps the saved history of %s", async (sessionKey) => {
  const saved = await createStoredSession("saved-session", {}, sessionKey);
  const { sessionId, storePath } = saved;
  const { databasePath, remaining, search } = await createLongStoredSession(saved);
  await upsertSessionEntryCore({ sessionKey, storePath }, { sessionId, label: "Family" });
  const history = await loadTranscriptEvents({ sessionKey, sessionId, storePath });
  expect(history).toHaveLength(1_501);

  await restartWithDatabase(databasePath);
  expect(loadSessionEntry({ sessionKey, storePath })).toMatchObject({ sessionId, label: "Family" });
  expect(await loadTranscriptEvents({ sessionKey, sessionId, storePath })).toEqual(history);

  const found = await search();
  expect(found.payload).toMatchObject({ results: expect.arrayContaining([expect.anything()]) });

  const rows = remaining();
  expect(
    await directSessionReq("sessions.delete", { key: sessionKey, deleteTranscript: false }),
  ).toMatchObject({ ok: true, payload: { deleted: true } });
  await restartWithDatabase(databasePath);
  expect(remaining()).toEqual(rows);
  await upsertSessionEntryCore({ sessionKey, storePath }, { sessionId, updatedAt: 2 });
  expect(await loadTranscriptEvents({ sessionKey, sessionId, storePath })).toEqual(history);
});

test("purging a long chat keeps a session that already uses its placeholder key", async () => {
  const { purge, remaining, sessionId, storePath } = await createLongStoredSession();
  const other = {
    sessionKey: resolveDeletedSessionStateKey("main", sessionId),
    sessionId: "other-session",
    storePath,
  };
  await upsertSessionEntryCore(other, sessionStoreEntry(other.sessionId));
  await replaceTranscriptEvents(other, [{ type: "session", id: other.sessionId }]);
  const history = await loadTranscriptEvents(other);

  expect(await purge()).toMatchObject({ ok: true, payload: { purgeStatus: "purged" } });
  expect(remaining()).toEqual({});
  expect(history).toHaveLength(1);
  expect(await loadTranscriptEvents(other)).toEqual(history);
});

test("Gateway startup finishes an interrupted purge of a long chat", async () => {
  const { databasePath, hiddenNodes, purge, remaining, search } = await createLongStoredSession();
  const interrupted = vi
    .spyOn(deletedSessionState, "finishDeletedSessionState")
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new Error("interrupted"));
  expect(await purge()).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("Run the same purge again") },
  });
  expect(interrupted).toHaveBeenCalledTimes(2);
  expect(remaining().transcript_events).toBe(1_501);
  expect(await search()).toMatchObject({ ok: true, payload: { results: [] } });

  const log = { info: vi.fn(), warn: vi.fn() };
  await restartWithDatabase(databasePath, log);
  expect(log.info).not.toHaveBeenCalled();
  expect(remaining()).toEqual({});
  expect(hiddenNodes()).toEqual([]);
});

test("repository ownership survives reset and archive, then permanent deletion releases it", async () => {
  const { storePath } = await createSessionStoreDir();
  const sessionKey = "agent:main:dashboard:repository-lifecycle";
  const repositories = repositoryWorkspaces.getSessionRepositoryWorkspaceStore();
  const repository = await repositories.create({
    agentId: "main",
    sessionKey,
    url: "https://github.com/openclaw/fixture.git",
    runSetupScript: false,
    assertCurrent: () => {},
  });
  await writeSessionStore({
    entries: {
      [sessionKey]: sessionStoreEntry("repository-lifecycle-session", {
        repositoryWorkspaceId: repository.workspaceId,
      }),
    },
  });
  const artifactRoot = repositories.artifactPath(repository.workspaceId);
  await fs.mkdir(artifactRoot, { recursive: true });
  await fs.writeFile(path.join(artifactRoot, "retained-checkpoint"), "accepted checkpoint");

  for (const [method, params] of [
    ["sessions.reset", { key: sessionKey }],
    ["sessions.patch", { key: sessionKey, archived: true }],
    ["sessions.patch", { key: sessionKey, archived: false }],
  ] as const) {
    const result = await directSessionReq(
      method,
      method === "sessions.patch"
        ? { ...params, expectedSessionId: loadSessionEntry({ sessionKey, storePath })!.sessionId }
        : params,
    );
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    const entry = loadSessionEntry({ sessionKey, storePath });
    expect(entry?.repositoryWorkspaceId).toBe(repository.workspaceId);
    expect(entry?.worktree).toBeUndefined();
    expect(entry?.spawnedCwd).toBeUndefined();
    expect(await repositories.get(repository.workspaceId)).toEqual(repository);
  }
  const denied = await directSessionReq("sessions.delete", {
    key: sessionKey,
    expectedSessionId: "replaced-session",
  });
  expect(denied.ok).toBe(false);
  expect(await repositories.get(repository.workspaceId)).toEqual(repository);
  expect(await fs.readFile(path.join(artifactRoot, "retained-checkpoint"), "utf8")).toBe(
    "accepted checkpoint",
  );
  const deleted = await directSessionReq("sessions.delete", { key: sessionKey });
  expect(deleted).toMatchObject({ ok: true, payload: { deleted: true } });
  expect(loadSessionEntry({ sessionKey, storePath })).toBeUndefined();
  expect(await repositories.get(repository.workspaceId)).toBeUndefined();
  await expect(fs.stat(artifactRoot)).rejects.toMatchObject({ code: "ENOENT" });
});

test.each(["owner grant", "retained placeholder", "folded sibling", "malformed row"] as const)(
  "repository cleanup preserves full logical absence checks for %s",
  async (boundary) => {
    const { storePath } = await createSessionStoreDir();
    const sessionKey = "agent:main:matrix:channel:!Mixed:example.org";
    const repositories = repositoryWorkspaces.getSessionRepositoryWorkspaceStore();
    const repository = await repositories.create({
      agentId: "main",
      sessionKey,
      url: "https://github.com/openclaw/fixture.git",
      assertCurrent: () => {},
    });
    const original = sessionStoreEntry("repository-cleanup-original", {
      repositoryWorkspaceId: repository.workspaceId,
    });
    await writeSessionStore({ entries: { [sessionKey]: original } });
    const artifactRoot = repositories.artifactPath(repository.workspaceId);
    await fs.mkdir(artifactRoot, { recursive: true });
    const artifact = path.join(artifactRoot, "retained-checkpoint");
    await fs.writeFile(artifact, "accepted checkpoint");
    const databasePath = resolveSqliteTargetFromSessionStorePath(storePath, {
      agentId: "main",
    }).path;
    if (!databasePath) {
      throw new Error("Repository cleanup fixture has no physical agent database");
    }
    const peer = new DatabaseSync(databasePath);
    cleanups.push(() => peer.close());
    const insertNode = peer.prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
    );
    const insertWindow = peer.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, ?, ?)",
    );
    const validateNode = peer.prepare(
      "UPDATE session_nodes SET entry_valid = ? WHERE session_key = ?",
    );
    const readRow = () =>
      peer.prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?").get(sessionKey);
    const successor = sessionStoreEntry("repository-cleanup-successor", {
      lifecycleRevision: "cleanup-successor-generation",
      repositoryWorkspaceId: repository.workspaceId,
    });
    let injected = false;
    let nativeAbsent = false;
    const ownerGrant = boundary === "owner grant";
    const placeholder = boundary === "retained placeholder";
    const inject = () => {
      expect(readRow()).toBeUndefined();
      if (ownerGrant) {
        replaceSessionEntrySync({ agentId: "main", storePath, sessionKey }, successor);
        injected = true;
        return;
      }
      const key = boundary === "folded sibling" ? sessionKey.toLowerCase() : sessionKey;
      const json = placeholder ? "{}" : "{";
      peer.exec("BEGIN IMMEDIATE");
      try {
        insertNode.run(key, successor.sessionId, json, successor.updatedAt);
        if (placeholder) {
          insertWindow.run(successor.sessionId, key, successor.updatedAt, successor.updatedAt);
        }
        validateNode.run(placeholder ? -1 : 1, key);
        peer.exec("COMMIT");
      } catch (error) {
        peer.exec("ROLLBACK");
        throw error;
      }
      injected = true;
    };
    const createStore = repositoryWorkspaces.createSessionRepositoryWorkspaceStore;
    vi.spyOn(repositoryWorkspaces, "createSessionRepositoryWorkspaceStore").mockImplementation(
      (options) => {
        const store = createStore(options);
        const remove = store.delete.bind(store);
        store.delete = async (input) => {
          if (input.workspaceId === repository.workspaceId && !ownerGrant) {
            inject();
          }
          await remove(input);
        };
        return store;
      },
    );
    probe.admission(operationAdmission, (request, grant, admit) => {
      const wrapped =
        isRecord(request.facts) && request.facts.kind === "session-entry-current"
          ? request.facts
          : undefined;
      const facts = wrapped?.domainFacts ?? request.facts;
      if (
        ownerGrant &&
        !injected &&
        request.stage === "commit" &&
        isRecord(facts) &&
        facts.workspaceId === repository.workspaceId &&
        facts.changed === true &&
        facts.workspace === undefined
      ) {
        nativeAbsent = wrapped !== undefined && wrapped.entry === undefined;
        admit(request, () => {
          inject();
          return grant();
        });
        return;
      }
      admit(request, grant);
    });
    const deletion = directSessionReq("sessions.delete", { key: sessionKey });
    if (placeholder) {
      await expect(deletion).resolves.toMatchObject({ ok: true, payload: { deleted: true } });
      expect(await repositories.get(repository.workspaceId)).toBeUndefined();
      await expect(fs.stat(artifactRoot)).rejects.toMatchObject({ code: "ENOENT" });
      expect(readRow()).toEqual({ entry_json: "{}" });
    } else {
      await expect(deletion).rejects.toThrow(
        ownerGrant
          ? "Session currency changed while awaiting its native grant"
          : "invalid persisted session row",
      );
      expect(await repositories.get(repository.workspaceId)).toEqual(repository);
      expect(await fs.readFile(artifact, "utf8")).toBe("accepted checkpoint");
    }
    expect(injected).toBe(true);
    if (ownerGrant) {
      expect(JSON.parse(String(readRow()?.entry_json))).toEqual({
        ...successor,
        delivery: { kind: "none" },
      });
      expect(nativeAbsent).toBe(true);
      expect(loadSessionEntry({ sessionKey, storePath })).toMatchObject(successor);
    }
  },
);

test("sessions.delete broadcasts the removed generation after a replacement appears", async () => {
  const { storePath, sessionKey } = await createStoredSession("generation-a");
  const broadcast = vi.fn();
  await deleteSession(sessionKey, {
    coercePayload: (payload) => {
      replaceSessionEntrySync({ sessionKey, storePath }, sessionStoreEntry("generation-b"));
      return payload;
    },
    context: {
      broadcastToConnIds: broadcast,
      getSessionEventSubscriberConnIds: () => new Set(["observer"]),
    },
  });
  expect(loadSessionEntry({ sessionKey, storePath })?.sessionId).toBe("generation-b");
  const removedGeneration = {
    sessionKey,
    agentId: "main",
    sessionId: "generation-a",
    reason: "delete",
    ts: expect.any(Number),
  };
  expect(broadcast.mock.calls.map(([event, payload]) => ({ event, payload }))).toEqual([
    { event: "socket.drain", payload: removedGeneration },
    { event: "sessions.changed", payload: removedGeneration },
    { event: "sessions.changed", payload: { reason: "delete", ts: expect.any(Number) } },
  ]);
});

test.each(["entry replacement", "authorization", "placement"] as const)(
  "sessions.delete rechecks %s after transcript materialization before committing",
  async (change) => {
    const lifecycleRevision = "materialization-race-revision";
    const updatedAt = 1_737_600_000_000;
    const replacement = { label: "concurrent replacement", lifecycleRevision, updatedAt };
    const replacing = change === "entry replacement";
    const { storePath, sessionKey, sessionId } = await createStoredSession(
      replacing ? "materialization-race-run" : undefined,
      replacing ? { lifecycleRevision, updatedAt } : undefined,
      replacing ? "agent:main:cron:materialization-race" : undefined,
    );
    const target = { sessionKey, sessionId, storePath };
    const events = [{ type: "session" as const, id: sessionId, content: "preserve transcript" }];
    await replaceTranscriptEvents(target, events);
    const { placementStore } = await loadGatewayWorkerEnvironmentStartupState();
    let authorized = true;
    afterSessionStateMaterialization(async () => {
      if (change === "entry replacement") {
        replaceSessionEntrySync(target, sessionStoreEntry(sessionId, replacement));
      } else if (change === "authorization") {
        authorized = false;
      } else {
        await placementStore.startDispatch({ sessionId, sessionKey, agentId: "main" });
      }
    });
    const deletion = directSessionReq(
      "sessions.delete",
      {
        key: sessionKey,
        ...(replacing
          ? { expectedLifecycleRevision: lifecycleRevision, expectedSessionId: sessionId }
          : {}),
      },
      {
        context: { workerSessionPlacementService: placementStore },
        sessionMutationAuthorization: {
          assertTargetCurrent: () => {},
          assertCurrent: () => {
            if (!authorized) {
              throw new Error("session access revoked");
            }
          },
        },
      },
    );
    if (change === "entry replacement") {
      await expect(deletion).resolves.toMatchObject({
        ok: false,
        error: {
          message: `Session ${sessionKey} changed before deletion. Retry.`,
          details: { reason: "session-changed" },
        },
      });
      expect(loadSessionEntry(target)).toMatchObject({ ...replacement, sessionId });
    } else {
      await expect(deletion).rejects.toThrow(
        change === "authorization" ? "session access revoked" : "changed before retirement",
      );
      expect(loadSessionEntry(target)?.sessionId).toBe(sessionId);
    }
    await expect(loadTranscriptEvents(target)).resolves.toEqual(events);
  },
);

test.each(["archive-publication", "worker-queue"] as const)(
  "sessions.delete accepts postcommit placement retirement during %s",
  async (phase) => {
    const { sessionKey, sessionId } = await createStoredSession();
    const { placementStore } = await loadGatewayWorkerEnvironmentStartupState();
    const claim = await placementStore.claimTurn({
      sessionId,
      sessionKey,
      agentId: "main",
      owner: { kind: "local" },
      claimId: "postcommit-claim",
      runId: "postcommit-run",
    });
    await placementStore.releaseTurn(claim);
    let retired = false;
    let placementService = placementStore;
    const retire = placementStore.retireSessionPlacementAsync.bind(placementStore);
    if (phase === "archive-publication") {
      const publish = sessionArchiveStore.publishSessionStateArchives;
      vi.spyOn(sessionArchiveStore, "publishSessionStateArchives").mockImplementation(
        async (...args) => {
          const result = await publish(...args);
          if (!loadSessionEntry({ sessionKey }) && !retired) {
            await placementStore.retireSessionPlacementAsync({
              sessionId,
              expectedState: "local",
              expectedGeneration: claim.placementGeneration,
            });
            retired = true;
          }
          return result;
        },
      );
    } else {
      placementService = {
        ...placementStore,
        async retireSessionPlacementAsync(...args: Parameters<typeof retire>) {
          expect(loadSessionEntry({ sessionKey })).toBeUndefined();
          expect(placementStore.get(sessionId)).toMatchObject({
            state: "local",
            generation: claim.placementGeneration,
            turnClaim: null,
          });
          await Promise.all([
            retire(...args).then(() => {
              retired = true;
            }),
            retire(...args),
          ]);
        },
      };
    }
    await deleteSession(sessionKey, {
      context: { workerSessionPlacementService: placementService },
    });
    expect(retired).toBe(true);
    expect(placementStore.get(sessionId)).toBeUndefined();
  },
);

async function createCompanion(runModel?: () => Promise<string>) {
  const { getRuntimeConfig } = await getGatewayConfigModule();
  const originalConfig = getRuntimeConfig();
  const cfg = companionRuntimeConfig(
    originalConfig,
    resolveAgentWorkspaceDir(originalConfig, "main"),
  );
  await publishCompanionRuntime(cfg, process.env.OPENCLAW_CONFIG_PATH);
  // The Gateway test harness stubs the side fork for /btw tests; Side chat here needs the real one.
  const { runSessionSideFork } = await vi.importActual<
    typeof import("../agents/session-side-fork.js")
  >("../agents/session-side-fork.js");
  const sideFork = getGatewayTestHoistedState().runSessionSideFork;
  // The harness types its stub loosely; this test only feeds it Side chat requests.
  sideFork.mockImplementation((params) =>
    runSessionSideFork(params as Parameters<typeof runSessionSideFork>[0]),
  );
  const settleCleanup = observeCompanionCleanup();
  cleanups.push(async () => {
    await settleCleanup();
    sideFork.mockReset();
    runLoop.mockReset();
    await resetPreparedModelRuntimeSnapshotsForTest();
  });
  runLoop.mockReset().mockImplementation(async () => ({
    payloads: [
      { text: await (runModel ?? (async () => "Synthetic answer from the selected session."))() },
    ],
    meta: { durationMs: 1 },
  }));
  const service = createSessionCompanion({
    scheduler: createTestGatewayScheduler(),
    getConfig: getRuntimeConfig,
  });
  companions.add(service);
  return service;
}

/** Seeds a main-chat message (a fork needs saved context), then asks through the RPC. */
async function ask(
  service: SessionCompanionService,
  sessionKey: string,
  question: string,
  agentId = "main",
) {
  const { getRuntimeConfig } = await getGatewayConfigModule();
  const storePath = resolveSessionStorePathCore(getRuntimeConfig().session?.store, { agentId });
  const sessionId = loadSessionEntry({ agentId, sessionKey, storePath })?.sessionId;
  if (!sessionId) {
    throw new Error(`Side chat fixture has no session for ${sessionKey}`);
  }
  await seedLinearSessionTranscript({
    agentId,
    sessionKey,
    sessionId,
    storePath,
    contents: ["Main chat message."],
  });
  const response = await directSessionReq<{ answer: string; ts: number }>(
    "sessions.companion.ask",
    { sessionKey, agentId, question },
    {
      context: { sessionCompanion: service },
      client: { connId: `conn-${agentId}`, connect: { scopes: ["operator.admin"] } } as never,
    },
  );
  if (!response.ok) {
    throw Object.assign(new Error(response.error?.message), {
      reason: (response.error?.details as { reason?: string } | undefined)?.reason,
    });
  }
  return response.payload;
}

async function readState(service: SessionCompanionService, sessionKey: string, agentId = "main") {
  const response = await directSessionReq<SessionsCompanionStateResult>(
    "sessions.companion.state",
    { sessionKey, agentId },
    { context: { sessionCompanion: service } },
  );
  expect(response.ok, response.error?.message).toBe(true);
  if (!response.payload) {
    throw new Error("sessions.companion.state returned no payload");
  }
  return response.payload;
}

test("sessions.delete isolates Side chat for the same global key and session ID in another agent", async () => {
  const stores = await createConfiguredGlobalAgentSessionStore();
  await writeSessionStore({
    agentId: "work",
    entries: { global: sessionStoreEntry("sess-main-global") },
    storePath: stores.workStorePath,
  });
  const service = await createCompanion();
  cleanups.push(() => resetConfiguredGlobalAgentSessionStore(stores));
  await ask(service, "global", "Main agent question?", "main");
  await ask(service, "global", "Work agent question?", "work");
  const mainBefore = await readState(service, "global", "main");

  const deleted = await directSessionReq("sessions.delete", { key: "global", agentId: "work" });
  expect(deleted).toMatchObject({ ok: true, payload: { deleted: true } });
  expect(await readState(service, "global", "main")).toEqual(mainBefore);
  expect((await readState(service, "global", "work")).exchanges).toEqual([]);
});

test("a delayed deletion event cannot erase Side chat for a newer generation", async () => {
  const { sessionKey } = await createStoredSession("old-generation");
  const service = await createCompanion();
  await ask(service, sessionKey, "Old generation question?");
  let deletion: Extract<SessionIdentityMutation, { kind: "delete" }> | undefined;
  const stop = onSessionIdentityMutation((event) => {
    if (event.kind === "delete" && event.previous.sessionId === "old-generation") {
      deletion = event;
    }
  });
  try {
    await deleteSession(sessionKey);
  } finally {
    stop();
  }
  expect(deletion).toBeDefined();
  expect((await readState(service, sessionKey)).exchanges).toEqual([]);
  const recreated = await directSessionReq("sessions.patch", {
    key: sessionKey,
    label: "Recreated session",
  });
  expect(recreated.ok, recreated.error?.message).toBe(true);
  expect((await readState(service, sessionKey)).exchanges).toEqual([]);
  await ask(service, sessionKey, "New generation question?");
  const newState = await readState(service, sessionKey);
  expect(newState?.exchanges.map((exchange) => exchange.question)).toEqual([
    "New generation question?",
  ]);

  emitSessionIdentityMutation(deletion!);
  expect(await readState(service, sessionKey)).toEqual(newState);
});

test("sessions.delete cancels a prepared Side chat ask before its late answer", async ({
  signal,
}) => {
  const { sessionKey } = await createStoredSession("active-generation");
  const pending = createDeferred<string>();
  const started = createTestCheckpoint();
  const service = await createCompanion(() => {
    started.resolve();
    return pending.promise;
  });
  const active = ask(service, sessionKey, "Can this survive deletion?");
  const failure = active.catch((error: unknown) => error);
  cleanups.push(async () => {
    pending.resolve("Late answer from the deleted session.");
    await active.catch(() => undefined);
  });
  await started.waitBefore(active, "Side chat settled before model start", signal);
  await deleteSession(sessionKey);
  expect(runLoop.mock.calls[0]?.[1].runParams.abortSignal?.aborted).toBe(true);
  pending.resolve("Late answer from the deleted session.");
  await expect(failure).resolves.toMatchObject({ reason: "context-unavailable" });
  expect((await readState(service, sessionKey)).exchanges).toEqual([]);
});
