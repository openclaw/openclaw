import path from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import * as processControl from "../agents/bash-process-control.js";
import { getSession, listRunningSessions } from "../agents/bash-process-registry.js";
import { createExecTool } from "../agents/bash-tools.exec-run.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { reconcileSubagentArchivePage } from "../config/sessions/session-subagent-archive.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { restoreArchivedSession } from "../sessions/session-archive-restore.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import {
  beginSessionEffect,
  isSessionMutationActive,
  runSessionMutation,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
} from "../sessions/session-controller.lifecycle.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  disposeSessionReadContexts,
  initializeSessionReadContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import {
  activeRunContext,
  identifiedClient,
  waitForArchivePhase,
  workerPlacement,
  placementReader,
  archiveLifecycleRequestContext,
  archiveTarget,
  expectArchived,
  invokeArchiveHandler,
  invokeVisibilityHandler,
} from "./server.sessions.archive-lifecycle.test-support.js";
import {
  resolveSessionMutationAuthorization,
  resolveSessionSharingTargetAsync,
} from "./session-sharing.js";
import { embeddedRunMock, writeSessionStore } from "./test-helpers.js";
import {
  directSessionReq,
  expectNoSessionQueueCleanup,
  getSessionsHandlers,
  sessionStoreEntry,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";
import { registerWorkerInferenceSessionControl } from "./worker-environments/inference-control-internal.js";
import { createWorkerInferenceDrainService } from "./worker-environments/inference-control.test-helpers.js";
import type { WorkerPlacementDispatchService } from "./worker-environments/placement-dispatch.js";
import type { WorkerSessionPlacementRecord } from "./worker-environments/placement-record.js";

vi.mock("../agents/bash-process-control.js", { spy: true });

const {
  createConfiguredGlobalAgentSessionStore,
  createSessionStoreDir,
  resetConfiguredGlobalAgentSessionStore,
} = setupGatewaySessionsHandlerTestHarness();

type ArchiveCleanup = {
  signal: AbortSignal;
  track: <T>(promise: Promise<T>) => Promise<T>;
  releaseOnAbort: (release: () => void) => void;
  dispose: (dispose: () => void) => void;
};
const archiveFixture = createFixtureLifetime();
const sharedEntry = {
  createdVia: "operator",
  createdActor: { type: "human", source: "profile", id: "archive-owner" },
  visibility: "shared",
} as const;

async function createArchiveSession(
  name: string,
  entry: Parameters<typeof sessionStoreEntry>[1] = {},
) {
  const { storePath } = await createSessionStoreDir();
  const sessionKey = `agent:main:${name}`;
  const sessionId = `session-${name}`;
  const runId = `run-${name}`;
  await writeSessionStore({ entries: { [sessionKey]: sessionStoreEntry(sessionId, entry) } });
  return {
    storePath,
    sessionKey,
    sessionId,
    runId,
    read: () => loadSessionEntry({ storePath, sessionKey }),
    admit: (signal: AbortSignal, onInterrupt?: () => void) =>
      beginSessionEffect({
        signal,
        scope: storePath,
        identities: [sessionKey, sessionId],
        assertAllowed: () => {},
        onInterrupt,
      }),
  };
}

async function activeArchive(
  name: string,
  cleanup: ArchiveCleanup,
  options: Pick<
    Parameters<typeof activeRunContext>[0],
    "ownerConnId" | "terminalPersistenceError"
  > = {},
  entry: Parameters<typeof sessionStoreEntry>[1] = {},
) {
  const session = await createArchiveSession(name, entry);
  const persistence = createDeferredCore();
  const active = await activeRunContext({ ...session, persistence, ...options });
  cleanup.dispose(active.unsubscribe);
  cleanup.releaseOnAbort(() => persistence.resolve());
  return { ...session, persistence, active };
}

function placementFixture(
  session: Pick<WorkerSessionPlacementRecord, "sessionId" | "sessionKey">,
  beforeReclaim?: () => Promise<void>,
) {
  let placement = workerPlacement({ ...session, state: "active" });
  const dispatch = vi.fn();
  const reclaim = vi.fn(async () => {
    if (beforeReclaim) {
      await beforeReclaim();
    }
    placement = workerPlacement({ ...session, state: "reclaimed" });
    return placement as Extract<WorkerSessionPlacementRecord, { state: "reclaimed" }>;
  });
  return {
    current: () => placement,
    reclaim,
    dispatch,
    context: {
      workerSessionPlacementService: placementReader(() => placement),
      workerPlacementDispatchService: { dispatch, reclaim },
    },
  };
}

async function captureArchiveAuthority(
  session: Awaited<ReturnType<typeof createArchiveSession>>,
  active: Awaited<ReturnType<typeof activeRunContext>>,
  current: Parameters<typeof placementReader>[0],
  reclaim: WorkerPlacementDispatchService["reclaim"],
) {
  const { sessionKey, sessionId } = session;
  const owner = identifiedClient("archive-owner");
  const archiver = identifiedClient("archive-owner");
  const context = await archiveLifecycleRequestContext(active.context);
  context.workerSessionPlacementService = placementReader(current);
  context.workerPlacementDispatchService = { dispatch: vi.fn(), reclaim };
  await initializeSessionReadContext(context);
  const authorized = resolveSessionMutationAuthorization({
    client: archiver,
    method: "sessions.patch",
    requestParams: { key: sessionKey, archived: true },
    context,
  });
  expect(authorized.error).toBeNull();
  const authorization = authorized.authorization;
  if (!authorization) {
    throw new Error("expected captured archive authorization");
  }
  return {
    context,
    archiver,
    share: () =>
      invokeVisibilityHandler({ client: owner, context, sessionKey, visibility: "draft" }),
    archive: () =>
      invokeArchiveHandler({
        authorization,
        client: archiver,
        context,
        sessionKey,
        expectedSessionId: sessionId,
      }),
  };
}

async function createArchiveBatch() {
  const { storePath } = await createSessionStoreDir();
  const keys = ["agent:main:archive-first", "agent:main:archive-second"] as const;
  const ids = ["session-first", "session-second"] as const;
  await writeSessionStore({
    entries: Object.fromEntries(keys.map((key, i) => [key, sessionStoreEntry(ids[i]!)])),
  });
  return {
    storePath,
    keys,
    ids,
    archive: (context?: Record<string, unknown>) =>
      directSessionReq<{
        outcomes: Array<{
          key: string;
          ok: boolean;
          error?: { code: string; retryable?: boolean };
        }>;
      }>(
        "sessions.patchMany",
        { targets: keys.map((key, i) => archiveTarget(key, ids[i]!)), patch: { archived: true } },
        { context },
      ),
    expectArchived: () => keys.forEach((key) => expectArchived(storePath, key)),
    success: keys.map((key) => ({ key, ok: true })),
  };
}

function archiveSession(
  sessionKey: string,
  sessionId: string,
  options: Parameters<typeof directSessionReq>[2] = {},
) {
  return directSessionReq(
    "sessions.patch",
    { key: sessionKey, archived: true, expectedSessionId: sessionId },
    options,
  );
}

function expectArchiveUnavailable(
  result: Awaited<ReturnType<typeof archiveSession>>,
  storePath: string,
  sessionKey: string,
  retryable = false,
) {
  expect(result).toMatchObject({ ok: false, error: { code: "UNAVAILABLE", retryable } });
  expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
}

function withArchiveCleanup(signal: AbortSignal, run: (fixture: ArchiveCleanup) => Promise<void>) {
  return archiveFixture.run(async () => {
    signal.throwIfAborted();
    const releases: Array<() => void> = [];
    const disposals: Array<() => void> = [];
    const pending: Promise<unknown>[] = [];
    const release = () => releases.forEach((cleanup) => cleanup());
    signal.addEventListener("abort", release, { once: true });
    try {
      await run({
        signal,
        track: (promise) => {
          pending.push(promise);
          return promise;
        },
        releaseOnAbort: (cleanup) => {
          releases.push(cleanup);
          if (signal.aborted) {
            cleanup();
          }
        },
        dispose: (cleanup) => disposals.push(cleanup),
      });
    } finally {
      release();
      await Promise.allSettled(pending);
      disposals.forEach((cleanup) => cleanup());
      signal.removeEventListener("abort", release);
    }
  });
}

function archiveTest(name: string, run: (fixture: ArchiveCleanup) => Promise<void>) {
  test(name, ({ signal }) => withArchiveCleanup(signal, run));
}

afterEach(async () => {
  await archiveFixture.cleanup();
  await disposeSessionReadContexts();
});

test("archiving one session archives hidden workers but keeps visible chats active", async () => {
  const stores = await createConfiguredGlobalAgentSessionStore();
  const { mainStorePath: storePath, workStorePath } = stores;
  try {
    const parent = "agent:main:archive-parent";
    const child = "agent:main:subagent:archive-child";
    const grandchild = "agent:work:subagent:archive-grandchild";
    const visible = "agent:main:dashboard:archive-supervised";
    const independent = "agent:main:dashboard:archive-independent";
    const independentChild = "agent:main:subagent:archive-independent-child";
    await writeSessionStore({
      agentId: "main",
      storePath,
      entries: {
        [parent]: sessionStoreEntry("archive-parent", sharedEntry),
        [child]: sessionStoreEntry("archive-child", {
          spawnedBy: parent,
          parentSessionKey: parent,
        }),
        [visible]: sessionStoreEntry("archive-supervised", {
          createdVia: "spawn",
          parentSessionKey: parent,
          completionOwnerSessionKey: parent,
        }),
        [independent]: sessionStoreEntry("archive-independent", {
          createdVia: "spawn",
          parentSessionKey: parent,
          createdIndependently: true,
        }),
        [independentChild]: sessionStoreEntry("archive-independent-child", {
          spawnedBy: independent,
          parentSessionKey: independent,
        }),
      },
    });

    await writeSessionStore({
      agentId: "work",
      storePath: workStorePath,
      entries: {
        [grandchild]: sessionStoreEntry("archive-grandchild", {
          spawnedBy: child,
          parentSessionKey: child,
        }),
      },
    });
    const actor = { client: identifiedClient("archive-owner") };
    const archive = await archiveSession(parent, "archive-parent", actor);
    expect(archive.ok, archive.error?.message).toBe(true);
    const archivedAt = (sessionKey: string) =>
      (sessionKey === grandchild
        ? loadSessionEntry({ agentId: "work", storePath: workStorePath, sessionKey })
        : loadSessionEntry({ agentId: "main", storePath, sessionKey })
      )?.archivedAt;
    await expect.poll(() => archivedAt(grandchild)).toEqual(expect.any(Number));
    expect(archivedAt(child)).toEqual(expect.any(Number));
    expect(archivedAt(visible)).toBeUndefined();
    expect(archivedAt(independent)).toBeUndefined();
    expect(archivedAt(independentChild)).toBeUndefined();
    const restored = await directSessionReq(
      "sessions.patch",
      { key: parent, archived: false, expectedSessionId: "archive-parent" },
      actor,
    );
    expect(restored.ok, restored.error?.message).toBe(true);
    expect(archivedAt(parent)).toBeUndefined();
    expect(archivedAt(grandchild)).toEqual(expect.any(Number));
  } finally {
    await resetConfiguredGlobalAgentSessionStore(stores);
  }
});

test("side chats follow their main chat until they are moved to the sidebar", async () => {
  const stores = await createConfiguredGlobalAgentSessionStore();
  onTestFinished(() => resetConfiguredGlobalAgentSessionStore(stores));
  const { mainStorePath: storePath, workStorePath } = stores;
  const mainChat = "agent:main:dashboard:main-chat";
  const otherAgent = "agent:work:dashboard:side-chat";
  const promotedEarlier = "agent:main:dashboard:side-chat-promoted-earlier";
  const stuckMain = "agent:main:dashboard:stuck-main";
  const stuckSideChat = "agent:main:dashboard:stuck-side-chat";
  const sideChat = "agent:main:dashboard:side-chat";
  const putAway = "agent:main:dashboard:side-chat-put-away";
  const moved = "agent:main:dashboard:side-chat-moved";
  const fork = "agent:main:dashboard:fork";
  const child = { ...sharedEntry, parentSessionKey: mainChat } as const;
  await writeSessionStore({
    agentId: "work",
    storePath: workStorePath,
    entries: {
      [otherAgent]: sessionStoreEntry("side-chat-work", { ...child, createdSurface: "side-chat" }),
    },
  });
  await writeSessionStore({
    agentId: "main",
    storePath,
    entries: {
      [promotedEarlier]: sessionStoreEntry("side-chat-promoted-earlier", {
        ...child,
        createdSurface: "side-chat",
        sidebarRoot: true,
      }),
      [stuckMain]: sessionStoreEntry("stuck-main", sharedEntry),
      [stuckSideChat]: sessionStoreEntry("stuck-side-chat", {
        ...sharedEntry,
        parentSessionKey: stuckMain,
        createdSurface: "side-chat",
        modelSelectionLocked: true,
      }),
      [mainChat]: sessionStoreEntry("main-chat", sharedEntry),
      [sideChat]: sessionStoreEntry("side-chat", { ...child, createdSurface: "side-chat" }),
      [putAway]: sessionStoreEntry("side-chat-put-away", {
        ...child,
        createdSurface: "side-chat",
        archivedAt: 1,
      }),
      [moved]: sessionStoreEntry("side-chat-moved", { ...child, createdSurface: "side-chat" }),
      [fork]: sessionStoreEntry("fork", child),
    },
  });
  const actor = { client: identifiedClient("archive-owner") };
  const read = (sessionKey: string) =>
    sessionKey === otherAgent
      ? loadSessionEntry({ agentId: "work", storePath: workStorePath, sessionKey })
      : loadSessionEntry({ agentId: "main", storePath, sessionKey });
  const patch = async (key: string, sessionId: string, change: Record<string, unknown>) => {
    const result = await directSessionReq(
      "sessions.patch",
      { key, expectedSessionId: sessionId, ...change },
      actor,
    );
    expect(result.ok, result.error?.message).toBe(true);
  };

  await patch(moved, "side-chat-moved", { sidebarRoot: true });
  expect(read(moved)?.createdSurface).toBeUndefined();
  await patch(moved, "side-chat-moved", { sidebarRoot: false });
  expect(read(moved)).toMatchObject({ parentSessionKey: mainChat });
  expect(read(moved)?.createdSurface).toBeUndefined();
  await patch(promotedEarlier, "side-chat-promoted-earlier", { sidebarRoot: false });
  expect(read(promotedEarlier)?.createdSurface).toBeUndefined();

  const interrupted = vi.fn();
  const answering = await beginSessionEffect({
    scope: storePath,
    identities: [sideChat, "side-chat"],
    assertAllowed() {},
    onInterrupt() {
      interrupted();
      answering.release();
    },
  });
  onTestFinished(() => answering.release());
  await patch(mainChat, "main-chat", { archived: true });
  await expect.poll(() => read(sideChat)?.archivedAt).toEqual(expect.any(Number));
  expect(interrupted).toHaveBeenCalled();
  await expect.poll(() => read(otherAgent)?.archivedAt).toEqual(expect.any(Number));
  expect(read(moved)?.archivedAt).toBeUndefined();
  expect(read(fork)?.archivedAt).toBeUndefined();
  const listed = await directSessionReq<{
    sessions: Array<{ key: string; archivedWithParent?: boolean }>;
  }>("sessions.list", { archived: true }, actor);
  const archivedWithParent = new Map(
    listed.payload?.sessions.map((row) => [row.key, row.archivedWithParent]),
  );
  expect(archivedWithParent.get(sideChat)).toBe(true);
  expect(archivedWithParent.has(putAway)).toBe(true);
  expect(archivedWithParent.get(putAway)).toBeUndefined();
  const archivedList = await directSessionReq<{ sessions: Array<{ key: string }> }>(
    "sessions.list",
    { archived: true, excludeSideChats: true },
    actor,
  );
  expect(archivedList.payload?.sessions.map(({ key }) => key).toSorted()).toEqual(
    [mainChat, putAway].toSorted(),
  );

  await patch(mainChat, "main-chat", { archived: false });
  await expect.poll(() => read(sideChat)?.archivedAt).toBeUndefined();
  await expect.poll(() => read(otherAgent)?.archivedAt).toBeUndefined();
  expect(read(putAway)?.archivedAt).toBe(1);

  const refused = await directSessionReq(
    "sessions.delete",
    { key: stuckMain, expectedSessionId: "stuck-main" },
    actor,
  );
  expect(refused).toMatchObject({ ok: false, error: { code: "UNAVAILABLE", retryable: true } });
  expect(read(stuckMain)?.sessionId).toBe("stuck-main");

  const deleted = await directSessionReq(
    "sessions.delete",
    { key: mainChat, expectedSessionId: "main-chat" },
    actor,
  );
  expect(deleted.ok, deleted.error?.message).toBe(true);
  expect([read(sideChat), read(putAway), read(otherAgent)]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  expect(read(moved)?.sessionId).toBe("side-chat-moved");
  expect(read(fork)?.sessionId).toBe("fork");
});

test("a side chat that cannot be restored does not stop its main chat from reopening", async () => {
  const { storePath } = await createSessionStoreDir();
  const mainChat = "agent:main:dashboard:main-chat";
  const stuck = "agent:main:dashboard:a-stuck-side-chat";
  const sideChat = "agent:main:dashboard:side-chat";
  const moved = "agent:main:dashboard:z-moved-side-chat";
  const archived = { archivedAt: 1, $archivedWithParentAt: 1 };
  const child = { ...archived, parentSessionKey: mainChat, createdSurface: "side-chat" } as const;
  await writeSessionStore({
    agentId: "main",
    storePath,
    entries: {
      [mainChat]: sessionStoreEntry("main-chat", { archivedAt: 1 }),
      [stuck]: sessionStoreEntry("stuck-side-chat", child),
      [sideChat]: sessionStoreEntry("side-chat", child),
      [moved]: sessionStoreEntry("moved-side-chat", child),
    },
  });
  const read = (sessionKey: string) => loadSessionEntry({ agentId: "main", storePath, sessionKey });
  const restored = await restoreArchivedSession({
    agentId: "main",
    storePath,
    sessionKey: mainChat,
    entry: read(mainChat)!,
    assertCurrent() {},
    placementContext: {
      workerSessionPlacementService: {
        ...placementReader(() => undefined),
        getMany(sessionIds: readonly string[]) {
          if (sessionIds.includes("stuck-side-chat")) {
            const { createdSurface: _sideChat, ...entry } = read(moved)!;
            replaceSessionEntrySync(
              { agentId: "main", storePath, sessionKey: moved },
              { ...entry, sidebarRoot: true },
            );
            throw new Error("cloud worker unavailable");
          }
          return new Map();
        },
      },
    },
  });
  expect(restored).toMatchObject({ sessionId: "main-chat" });
  expect(restored?.archivedAt).toBeUndefined();
  expect(read(sideChat)?.archivedAt).toBeUndefined();
  expect(read(stuck)?.archivedAt).toBe(1);
  expect(read(moved)?.archivedAt).toBe(1);
});

test("reconciliation repairs prior archives without interrupting work or modifying missing-parent rows", async ({
  signal,
}) => {
  const { storePath } = await createSessionStoreDir();
  const parent = "agent:main:old-archive";
  const visible = "agent:main:dashboard:grouped";
  const running = "agent:main:subagent:running";
  const settled = "agent:main:acp:settled";
  const pinned = "agent:main:subagent:pinned";
  const missing = "agent:main:subagent:missing";
  const unlinked = "agent:main:subagent:unlinked";
  const orphan = "agent:main:dashboard:orphan-side-chat";
  const pinnedOrphan = "agent:main:dashboard:pinned-orphan";
  const leftActive = "agent:main:dashboard:left-active-side-chat";
  const putAwayLater = "agent:main:dashboard:already-put-away";
  await writeSessionStore({
    entries: {
      [parent]: sessionStoreEntry("old-archive", { archivedAt: 1 }),
      [visible]: sessionStoreEntry("grouped", {
        createdVia: "spawn",
        parentSessionKey: parent,
        completionOwnerSessionKey: parent,
        category: "Editorial",
      }),
      [running]: sessionStoreEntry("running", { spawnedBy: parent }),
      [settled]: sessionStoreEntry("settled", {
        createdVia: "spawn",
        spawnedBy: running,
        completionOwnerSessionKey: running,
      }),
      [pinned]: sessionStoreEntry("pinned", { spawnedBy: parent, pinnedAt: 1 }),
      [missing]: sessionStoreEntry("missing", { spawnedBy: "agent:main:missing-parent" }),
      [unlinked]: sessionStoreEntry("unlinked"),
      [leftActive]: sessionStoreEntry("left-active-side-chat", {
        createdVia: "operator",
        createdSurface: "side-chat",
        parentSessionKey: parent,
      }),
      [putAwayLater]: sessionStoreEntry("put-away-later", {
        createdVia: "operator",
        createdSurface: "side-chat",
        parentSessionKey: parent,
        archivedAt: 2,
        archiveReason: "manual",
      }),
      [orphan]: sessionStoreEntry("orphan-side-chat", {
        createdVia: "operator",
        createdSurface: "side-chat",
        parentSessionKey: "agent:main:dashboard:deleted-main",
      }),
      [pinnedOrphan]: sessionStoreEntry("pinned-orphan", {
        createdVia: "operator",
        createdSurface: "side-chat",
        parentSessionKey: "agent:main:dashboard:deleted-main",
        pinnedAt: 1,
      }),
    },
  });
  const store = { agentId: "main", storePath };
  const sweep = (reportOnly?: true) =>
    reconcileSubagentArchivePage({
      cfg: { session: { store: storePath, maintenance: { mode: "warn" } } },
      store,
      reportOnly,
    });
  const archivedAt = (sessionKey: string) => loadSessionEntry({ ...store, sessionKey })?.archivedAt;
  const onInterrupt = vi.fn();
  const admission = await beginSessionEffect({
    signal,
    scope: storePath,
    identities: [running, "running"],
    assertAllowed() {},
    onInterrupt,
  });
  try {
    expect(await sweep(true)).toMatchObject({
      archived: 0,
      unresolved: 4,
      samples: expect.arrayContaining([missing, orphan, pinnedOrphan, unlinked]),
    });
    expect(archivedAt(orphan)).toBeUndefined();
    expect(archivedAt(settled)).toBeUndefined();
    expect(await sweep()).toMatchObject({ archived: 3, unresolved: 2 });
    expect(archivedAt(settled)).toEqual(expect.any(Number));
    expect(archivedAt(orphan)).toEqual(expect.any(Number));
    expect(archivedAt(pinnedOrphan)).toBeUndefined();
    expect(loadSessionEntry({ ...store, sessionKey: pinnedOrphan })).toMatchObject({
      sidebarRoot: true,
      pinnedAt: 1,
    });
    expect(archivedAt(running)).toBeUndefined();
    expect(onInterrupt).not.toHaveBeenCalled();
  } finally {
    admission.release();
  }
  expect(await sweep()).toMatchObject({ archived: 1, unresolved: 2 });
  expect(archivedAt(running)).toEqual(expect.any(Number));
  expect(archivedAt(visible)).toBeUndefined();
  expect(archivedAt(pinned)).toBeUndefined();
  expect(archivedAt(missing)).toBeUndefined();
  expect(archivedAt(unlinked)).toBeUndefined();
  expect(await sweep()).toMatchObject({ archived: 0, unresolved: 2 });

  expect(archivedAt(leftActive)).toEqual(expect.any(Number));
  const restored = await directSessionReq("sessions.patch", {
    key: parent,
    expectedSessionId: "old-archive",
    archived: false,
  });
  expect(restored.ok, restored.error?.message).toBe(true);
  await expect.poll(() => archivedAt(leftActive)).toBeUndefined();
  expect(archivedAt(putAwayLater)).toBe(2);
});

archiveTest(
  "sessions.patch cancels active work and commits only after admission and terminal persistence drain",
  async (cleanup) => {
    const { signal, track } = cleanup;
    const { storePath, sessionKey, sessionId, active, persistence } = await activeArchive(
      "archive-active",
      cleanup,
      { ownerConnId: "different-connection" },
    );
    const archive = track(
      archiveSession(sessionKey, sessionId, {
        context: active.context,
        client: { connId: "archive-writer", connect: { scopes: ["operator.write"] } } as never,
      }),
    );
    await waitForArchivePhase(active.aborted, archive, signal);
    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();

    let replacementAdmitted = false;
    const replacement = track(
      beginSessionEffect({
        signal,
        scope: storePath,
        identities: [sessionKey, sessionId],
        assertAllowed: () => {
          replacementAdmitted = true;
          if (loadSessionEntry({ storePath, sessionKey })?.archivedAt !== undefined) {
            throw new Error("archived");
          }
        },
      }).then(
        (lease) => {
          lease.release();
          return lease;
        },
        (error: unknown) => error,
      ),
    );
    await Promise.resolve();
    expect(replacementAdmitted).toBe(false);

    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
    persistence.resolve();

    const archived = await archive;
    expect(archived.ok).toBe(true);
    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toEqual(expect.any(Number));
    expect(await replacement).toBeInstanceOf(Error);
  },
);

test.for(["disconnect", "Stop", "profile change", "invalidation", "grant revocation"] as const)(
  "receipt Archive settles only its admitted drain after %s",
  (change, { signal }) =>
    withArchiveCleanup(signal, async (cleanup) => {
      const session = await activeArchive("receipt-drain", cleanup);
      const { active, persistence, storePath, sessionKey, sessionId } = session;
      const queuedKey = "agent:main:receipt-queued";
      await upsertSessionEntryCore(
        { storePath, sessionKey: queuedKey },
        { sessionId: "queued", updatedAt: 1 },
      );
      const entered = createDeferredCore();
      const release = createDeferredCore();
      cleanup.releaseOnAbort(() => release.resolve());
      const predecessor = cleanup.track(
        runSessionMutation({
          scope: storePath,
          identities: [queuedKey, "queued"],
          run: () => {
            entered.resolve();
            return release.promise;
          },
        }),
      );
      await waitForArchivePhase(entered.promise, predecessor, signal);

      const client = identifiedClient("receipt-owner");
      const connection = new AbortController();
      const stop = new AbortController();
      let grantCurrent = true;
      client.connect.caps = ["personal-session-pins"];
      client.connectionSignal = connection.signal;
      const starts: string[] = [];
      const context = await archiveLifecycleRequestContext({
        ...active.context,
        workerEnvironmentService: createWorkerInferenceDrainService((id) => {
          starts.push(id);
          return { drained: Promise.resolve(), hasWork: () => false, release() {} };
        }),
      });
      context.isConnectionActive = (id, expected) =>
        id === client.connId && expected === client && !connection.signal.aborted;
      const respond = vi.fn();
      const params = {
        patch: { archived: true, requestArchiveUndo: true },
        targets: [archiveTarget(sessionKey, sessionId), archiveTarget(queuedKey, "queued")],
      };
      const method = "sessions.patchMany";
      const handlers = await getSessionsHandlers();
      const archive = cleanup.track(
        Promise.resolve(
          handlers[method]!({
            req: { type: "req", id: "receipt-drain", method, params },
            params,
            respond,
            client,
            context,
            signal: stop.signal,
            hasCurrentClientAuthority: () => grantCurrent,
            isWebchatConnect: () => false,
          }),
        ).catch((error: unknown) => error),
      );
      await waitForArchivePhase(active.terminalStarted, archive, signal);
      expect(active.controller.signal.aborted).toBe(true);
      expect(session.read()?.archivedAt).toBeUndefined();
      if (change === "disconnect") {
        connection.abort();
      } else if (change === "grant revocation") {
        grantCurrent = false;
      } else if (change === "Stop") {
        stop.abort();
      } else if (change === "profile change") {
        client.authenticatedUserProfile!.profileId = "other";
      } else if (change === "invalidation") {
        client.invalidated = true;
      }
      release.resolve();
      persistence.resolve();
      expect(await archive).toMatchObject(
        change === "Stop" ? { name: "AbortError" } : { error: { code: "FORBIDDEN" } },
      );
      expect(starts).toEqual([sessionId]);
      expect(respond).not.toHaveBeenCalled();
      const queued = loadSessionEntry({ storePath, sessionKey: queuedKey });
      expect(queued?.sessionId).toBe("queued");
      expect(queued?.archivedAt).toBeUndefined();
      expect(session.read()?.archivedAt).toEqual(
        change === "Stop" ? undefined : expect.any(Number),
      );
    }),
);

archiveTest(
  "identity changes fence archive before cancellation and force fresh authorization",
  async (cleanup) => {
    const { signal, track, releaseOnAbort } = cleanup;
    const session = await activeArchive("archive-sharing-revocation", cleanup, {}, sharedEntry);
    const { storePath, sessionKey, sessionId, active } = session;
    let interrupted = false;
    const admission = await session.admit(signal, () => {
      interrupted = true;
    });
    const sharingCommitted = createDeferredCore();
    const releaseSharingMutation = createDeferredCore();
    releaseOnAbort(() => {
      releaseSharingMutation.resolve();
      admission.release();
    });
    const placement = workerPlacement({ sessionId, sessionKey, state: "active" });
    const reclaim = vi.fn();
    const authority = await captureArchiveAuthority(session, active, () => placement, reclaim);
    const { context: requestContext, archiver } = authority;
    const sharingTarget = await resolveSessionSharingTargetAsync({
      cfg: requestContext.getRuntimeConfig(),
      sessionKey,
    });
    if (!sharingTarget) {
      throw new Error("expected resolved sharing target");
    }

    let sharingSettled = false;
    const sharing = track(
      runSessionMutation({
        scope: sharingTarget.storePath,
        identities: [
          sharingTarget.canonicalKey,
          sharingTarget.storeKey,
          ...sharingTarget.storeKeys,
          sharingTarget.entry.sessionId,
        ],
        run: async () => {
          const response = await authority.share();
          sharingCommitted.resolve();
          await releaseSharingMutation.promise;
          return response;
        },
      }).finally(() => {
        sharingSettled = true;
      }),
    );
    await waitForArchivePhase(sharingCommitted.promise, sharing, signal);
    expect(isSessionMutationActive(sharingTarget.storePath, [sessionKey, sessionId])).toBe(true);
    expect(sharingSettled).toBe(false);
    expect(loadSessionEntry({ storePath, sessionKey })?.visibility).toBe("draft");
    archiver.authenticatedUserProfile!.profileId = "archive-viewer";

    let archiveSettled = false;
    const archive = track(
      authority.archive().finally(() => {
        archiveSettled = true;
      }),
    );
    await Promise.resolve();
    expect(archiveSettled).toBe(false);
    expect(interrupted).toBe(false);
    expect(active.controller.signal.aborted).toBe(false);
    expectNoSessionQueueCleanup();
    expect(reclaim).not.toHaveBeenCalled();
    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();

    releaseSharingMutation.resolve();
    expect(await sharing).toMatchObject({ ok: true });
    expect(loadSessionEntry({ storePath, sessionKey })?.visibility).toBe("draft");

    expect(await archive).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(interrupted).toBe(false);
    expect(active.controller.signal.aborted).toBe(false);
    expectNoSessionQueueCleanup();
    expect(reclaim).not.toHaveBeenCalled();
    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
  },
);

test.for(["creator", "changed identity"] as const)(
  "archive permits sharing during drain and revalidates the %s before commit",
  (archiveRole, { signal }) =>
    withArchiveCleanup(signal, async (cleanup) => {
      const { track, releaseOnAbort } = cleanup;
      const session = await activeArchive("archive-before-sharing", cleanup, {}, sharedEntry);
      const { storePath, sessionKey, active, persistence } = session;
      const reclaimGate = createDeferredCore();
      const reclaimEntered = createDeferredCore();
      releaseOnAbort(() => {
        reclaimGate.resolve();
      });
      const { current, reclaim } = placementFixture(session, async () => {
        reclaimEntered.resolve();
        await reclaimGate.promise;
      });
      const authority = await captureArchiveAuthority(session, active, current, reclaim);
      const { archiver } = authority;

      const archive = track(authority.archive());
      await waitForArchivePhase(active.aborted, archive, signal);

      const sharing = track(authority.share());
      expect(await sharing).toMatchObject({ ok: true });
      expect(loadSessionEntry({ storePath, sessionKey })?.visibility).toBe("draft");
      expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
      if (archiveRole === "changed identity") {
        archiver.authenticatedUserProfile!.profileId = "archive-viewer";
      }

      persistence.resolve();
      if (archiveRole === "changed identity") {
        expect(await archive).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
        expect(reclaim).not.toHaveBeenCalled();
        expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
        return;
      }
      await waitForArchivePhase(reclaimEntered.promise, archive, signal);
      expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
      reclaimGate.resolve();
      expect(await archive).toMatchObject({ ok: true });
      expect(session.read()).toMatchObject({ archivedAt: expect.any(Number), visibility: "draft" });
    }),
);

archiveTest(
  "alias archive lets an earlier alias mutation finish before canonical reclaim",
  async ({ signal, track, releaseOnAbort }) => {
    const aliasKey = "aaa-archive-cloud-alias";
    const session = await createArchiveSession(aliasKey);
    const { storePath, sessionKey, sessionId } = session;
    const reclaimEntered = createDeferredCore();
    const allowNestedReclaim = createDeferredCore();
    const contenderRelease = createDeferredCore();
    const contenderStarted = createDeferredCore();
    const { current, context } = placementFixture(session, async () => {
      reclaimEntered.resolve();
      await allowNestedReclaim.promise;
      await runSessionMutation({
        scope: storePath,
        identities: [aliasKey, sessionKey, sessionId],
        run: async () => {},
      });
    });
    releaseOnAbort(() => {
      contenderRelease.resolve();
      allowNestedReclaim.resolve();
    });
    const archive = track(archiveSession(aliasKey, sessionId, { context }));
    await racePromiseWithAbortSignal(reclaimEntered.promise, signal);
    const contender = track(
      runSessionMutation({
        scope: storePath,
        identities: [aliasKey],
        run: async () => {
          contenderStarted.resolve();
          await contenderRelease.promise;
        },
      }),
    );
    await racePromiseWithAbortSignal(contenderStarted.promise, signal);
    allowNestedReclaim.resolve();

    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
    contenderRelease.resolve();
    const [result] = await Promise.all([archive, contender]);
    expect(result.ok).toBe(true);
    expect(current().state).toBe("reclaimed");
    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toEqual(expect.any(Number));
  },
);

test("sessions.patch returns its drain timeout while cleanup still fences admission", async () => {
  const { storePath, sessionKey, sessionId, runId } =
    await createArchiveSession("archive-owned-timeout");
  const persistence = createDeferredCore();
  const active = await activeRunContext({ runId, sessionId, sessionKey, persistence });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let responded = false;
  let successorEntered = false;
  let successor: Promise<void> | undefined;
  const cleanup = new AsyncWorkScope();
  const archive = archiveSession(sessionKey, sessionId, {
    context: {
      ...active.context,
      trackExecution: <T>(run: () => T | Promise<T>) => cleanup.track(run),
    },
  }).then((result) => {
    responded = true;
    return result;
  });
  try {
    await active.aborted;
    await vi.advanceTimersByTimeAsync(SESSION_CONTROLLER_DRAIN_TIMEOUT_MS + 1);
    expect(responded).toBe(true);
    const result = await archive;
    expectArchiveUnavailable(result, storePath, sessionKey);
    successor = withSessionTurn({ storePath, sessionKey, sessionId }, async () => {
      successorEntered = true;
    });
    await Promise.resolve();
    expect(successorEntered).toBe(false);
    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
    persistence.resolve();
    await archive;
    await cleanup.drain();
    await successor;
    successor = undefined;
    expect(successorEntered).toBe(true);
    const retry = await archiveSession(sessionKey, sessionId, { context: active.context });
    expect(retry.ok).toBe(true);
    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toEqual(expect.any(Number));
  } finally {
    persistence.resolve();
    await archive;
    await cleanup.drain();
    if (successor) {
      await successor.catch(() => undefined);
    }
    active.unsubscribe();
    vi.useRealTimers();
  }
});

test.each(["active work", "unavailable drain", "runtime drain rejection"] as const)(
  "sessions.patch fails closed on %s",
  async (failure) => {
    const retained = { abortedLastRun: true, lifecycleRunId: "retained-worker-run" };
    const { storePath, sessionKey, sessionId } = await createArchiveSession(
      "archive-worker-drain",
      failure === "active work" ? retained : {},
    );
    const release = vi.fn();
    const workerEnvironmentService =
      failure === "active work"
        ? createWorkerInferenceDrainService(() => ({
            drained: Promise.resolve(),
            hasWork: () => true,
            release,
          }))
        : failure === "runtime drain rejection"
          ? createWorkerInferenceDrainService(() => {
              throw new Error("runtime drain refused");
            })
          : {};
    if (failure === "unavailable drain") {
      registerWorkerInferenceSessionControl(workerEnvironmentService, {
        hasSession: () => true,
        reserveSessionDrain: () => {
          throw new Error("Worker inference drain is unavailable");
        },
        captureSessionCancellation: () => ({
          runIds: [],
          settled: Promise.resolve(),
          executing: false,
          cancel: async () => [],
        }),
        resolveSessionTargetForRunId: () => undefined,
      });
    }
    const archived = await archiveSession(sessionKey, sessionId, {
      context: { workerEnvironmentService },
    });
    expectArchiveUnavailable(archived, storePath, sessionKey, failure === "active work");
    if (failure === "active work") {
      expect(loadSessionEntry({ storePath, sessionKey })).toMatchObject(retained);
      expect(release).toHaveBeenCalledOnce();
    }
  },
);

archiveTest(
  "sessions.patch returns UNAVAILABLE when terminal persistence fails",
  async (cleanup) => {
    const { signal, track } = cleanup;
    const { storePath, sessionKey, sessionId, active } = await activeArchive(
      "archive-persistence-failure",
      cleanup,
      { terminalPersistenceError: new Error("disk full") },
    );

    const archive = track(archiveSession(sessionKey, sessionId, { context: active.context }));
    const archived = await racePromiseWithAbortSignal(archive, signal);
    expect(active.controller.signal.aborted).toBe(true);
    expectArchiveUnavailable(archived, storePath, sessionKey);
  },
);

test.each(["main", "global", "unknown"] as const)(
  "sessions.patch rejects %s before cancellation or entry creation",
  async (key) => {
    const { storePath } = await createSessionStoreDir();
    await writeSessionStore({
      entries: key === "main" ? { main: sessionStoreEntry("session-main") } : {},
    });
    const globalFixture =
      key === "global" ? await createConfiguredGlobalAgentSessionStore() : undefined;
    if (key !== "unknown") {
      embeddedRunMock.activeIds.add(key === "main" ? "session-main" : "sess-main-global");
    }
    try {
      const result = await directSessionReq("sessions.patch", {
        key,
        archived: true,
        ...(key === "global" ? { agentId: "main" } : {}),
      });
      const message = key === "unknown" ? "unknown session sentinel" : "main session";
      expect(result).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining(message) },
      });
      expect(embeddedRunMock.abortCalls).toEqual([]);
      expectNoSessionQueueCleanup();
      if (key === "unknown") {
        expect(loadSessionEntry({ storePath, sessionKey: key })).toBeUndefined();
      } else if (key === "main") {
        expect(loadSessionEntry({ storePath, sessionKey: key })?.archivedAt).toBeUndefined();
      }
    } finally {
      if (globalFixture) {
        await resetConfiguredGlobalAgentSessionStore(globalFixture);
      }
    }
  },
);

test.for([
  ["prepares independent archive drains concurrently and releases in target order", false],
  ["attempts every archive drain release without masking success", true],
] as const)("sessions.patchMany %s", ([, releaseFails], { signal }) =>
  withArchiveCleanup(signal, async ({ track, releaseOnAbort }) => {
    const batch = await createArchiveBatch();
    const [firstSessionId] = batch.ids;
    const firstDrained = createDeferredCore();
    const firstStarted = createDeferredCore();
    const secondStarted = createDeferredCore();
    const firstRelease = vi.fn(() => {
      if (releaseFails) {
        throw new Error("release failed");
      }
    });
    const secondRelease = vi.fn();
    const beginInferenceSessionDrain = vi.fn((sessionId: string) => {
      (sessionId === firstSessionId ? firstStarted : secondStarted).resolve();
      return {
        drained: sessionId === firstSessionId ? firstDrained.promise : Promise.resolve(),
        hasWork: () => false,
        release: sessionId === firstSessionId ? firstRelease : secondRelease,
      };
    });

    releaseOnAbort(() => firstDrained.resolve());
    const archive = track(
      batch.archive({
        workerEnvironmentService: createWorkerInferenceDrainService(beginInferenceSessionDrain),
      }),
    );
    await waitForArchivePhase(
      Promise.all([firstStarted.promise, secondStarted.promise]),
      archive,
      signal,
    );
    expect(firstRelease).not.toHaveBeenCalled();
    expect(secondRelease).not.toHaveBeenCalled();
    firstDrained.resolve();

    const result = await archive;
    expect(result.ok).toBe(true);
    expect(result.payload?.outcomes).toEqual(batch.success);
    expect(firstRelease).toHaveBeenCalledOnce();
    expect(secondRelease).toHaveBeenCalledOnce();
    expect(firstRelease.mock.invocationCallOrder[0]).toBeLessThan(
      secondRelease.mock.invocationCallOrder[0]!,
    );
    batch.expectArchived();
  }),
);

test("sessions.patchMany isolates a failed archive drain and continues later targets", async () => {
  const batch = await createArchiveBatch();
  const {
    storePath,
    keys: [stuckKey, idleKey],
    ids: [stuckSessionId],
  } = batch;
  const workerEnvironmentService = createWorkerInferenceDrainService((sessionId) => {
    if (sessionId === stuckSessionId) {
      throw new Error("runtime drain refused");
    }
    return { drained: Promise.resolve(), hasWork: () => false, release: () => {} };
  });

  const result = await batch.archive({ workerEnvironmentService });

  expect(result.ok).toBe(true);
  expect(result.payload?.outcomes).toEqual([
    {
      key: stuckKey,
      ok: false,
      error: expect.objectContaining({ code: "UNAVAILABLE", retryable: false }),
    },
    { key: idleKey, ok: true },
  ]);
  expect(loadSessionEntry({ storePath, sessionKey: stuckKey })?.archivedAt).toBeUndefined();
  expectArchived(storePath, idleKey);
});

archiveTest(
  "sessions.patch rejects a generation replaced after the exact preparation read",
  async (cleanup) => {
    const { signal, track } = cleanup;
    const session = await activeArchive("archive-generation-race", cleanup);
    const { storePath, sessionKey, sessionId, active, persistence } = session;
    const { current, dispatch, reclaim, context } = placementFixture(session);
    const archive = track(
      archiveSession(sessionKey, sessionId, { context: { ...active.context, ...context } }),
    );
    await waitForArchivePhase(active.terminalStarted, archive, signal);
    expect(active.controller.signal.aborted).toBe(true);
    await upsertSessionEntryCore(
      { storePath, sessionKey },
      { sessionId: "session-archive-generation-replacement", updatedAt: 2 },
    );
    persistence.resolve();

    const archived = await archive;
    expect(archived.ok).toBe(false);
    expect(archived.error).toMatchObject({
      code: "INVALID_REQUEST",
      details: { reason: "session-changed" },
    });
    expect(session.read()).toMatchObject({ sessionId: "session-archive-generation-replacement" });
    expect(loadSessionEntry({ storePath, sessionKey })?.archivedAt).toBeUndefined();
    expect(reclaim).not.toHaveBeenCalled();
    expect(current().state).toBe("active");
    expect(dispatch).not.toHaveBeenCalled();
  },
);

test.each([true, false])(
  "archive stops the chat's service and leftover process (stop confirmed=%s)",
  async (confirmed) => {
    if (process.platform === "win32") {
      return;
    }
    const { storePath, sessionKey, sessionId } = await createArchiveSession(
      `archive-processes-${confirmed}`,
    );
    const sleeper = `${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 60000)'`;
    const pids = await withEnvAsync(
      {
        OPENCLAW_SERVICE_MARKER: "archive-test",
        OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
        SHELL: "/bin/sh",
      },
      async () => {
        const exec = createExecTool({
          host: "gateway",
          mode: "full",
          ask: "off",
          allowBackground: true,
          notifyOnExit: false,
          scopeKey: sessionKey,
          cwd: path.dirname(storePath),
        });
        const service = await exec.execute("service", {
          command: `echo PID=$$; exec ${sleeper}`,
          background: true,
        });
        const { sessionId: id } = service.details as { sessionId: string };
        await vi.waitFor(() => expect(getSession(id)?.aggregated).toMatch(/PID=\d+/));
        const left = await exec.execute("left", {
          command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
        });
        return [
          getSession(id)!.aggregated,
          (left.details as { aggregated: string }).aggregated,
        ].map((text) => Number(/PID=(\d+)/.exec(text)![1]));
      },
    );
    try {
      expect(pids.every(isPidAlive)).toBe(true);
      if (!confirmed) {
        vi.mocked(processControl.stopSessionExecProcesses).mockRejectedValueOnce(
          new Error("Command cleanup could not be confirmed"),
        );
      }
      const archived = await archiveSession(sessionKey, sessionId);
      if (confirmed) {
        expect(archived.ok).toBe(true);
        expectArchived(storePath, sessionKey);
        expect(pids.filter(isPidAlive)).toEqual([]);
        expect(listRunningSessions().filter((session) => session.scopeKey === sessionKey)).toEqual(
          [],
        );
      } else {
        expectArchiveUnavailable(archived, storePath, sessionKey);
      }
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  },
  60_000,
);
