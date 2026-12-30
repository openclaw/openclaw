import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import * as sessionAccessorModule from "../../config/sessions/session-accessor.js";
import * as sessionStoreModule from "../../config/sessions/store-writer-state.js";
import type { SessionEntry, SessionPostCompactionDelegate } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  enqueuePostCompactionDelegateDelivery as enqueuePostCompactionDelegateDeliveryQueue,
  loadPendingSessionDelivery,
} from "../../infra/session-delivery-queue-storage.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { formatContinuationChildRunId } from "../../shared/continuation-run-key.js";
import { closeRetainedOpenClawStateReadConnections } from "../../state/openclaw-state-db-read-connection.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import type { ChainState, ContinuationRuntimeConfig } from "../continuation/types.js";
import {
  deliverQueuedPostCompactionDelegate,
  persistPendingPostCompactionDelegates,
  takePendingPostCompactionDelegates,
} from "./post-compaction-delegate-delivery.js";
import type {
  PostCompactionDelegateDeliveryDeps,
  QueuedPostCompactionDelegateDelivery,
} from "./post-compaction-delegate-delivery.types.js";
import {
  buildPostCompactionLifecycleEvent,
  drainPostCompactionDelegateDeliveries as drainPostCompactionDelegateDeliveriesDispatch,
  dispatchPostCompactionDelegates,
  type PostCompactionDelegateDispatchDeps,
} from "./post-compaction-delegate-dispatch.js";
import { normalizePostCompactionDelegate } from "./post-compaction-delegate-normalize.js";
import type { FollowupRun } from "./queue/types.js";

// post-compaction dispatch enqueues under the agent-qualified queue key
// (withSystemEventOwner), so the expectations name that key, not the bare one.
const MAIN_QUEUE_KEY = resolveSystemEventQueueKey("main", "main");
const stateDirs = createTempDirTracker();

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDirs.make("post-compaction-queueing-state-"));
  setRuntimeConfigSnapshot({});
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
});

const mockRegistryState = vi.hoisted(() => ({
  acceptedChildSessionKeys: new Set<string>(),
}));

// These cases cover queueing, not ownership: the source session has no stored row.
vi.mock("../continuation/requester-occurrence.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadRequesterSessionEntryInWorker: async () => undefined,
}));
vi.mock("../../agents/subagents/registry/subagent-registry-read.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSubagentRunByChildSessionKey: (childSessionKey: string) =>
    mockRegistryState.acceptedChildSessionKeys.has(childSessionKey)
      ? { runId: `run:${childSessionKey}`, childSessionKey }
      : null,
  hasLiveContinuationDelegateChildRun: (params: { childSessionKey: string }) =>
    mockRegistryState.acceptedChildSessionKeys.has(params.childSessionKey),
}));

const cfg: OpenClawConfig = {};
const VALID_TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

const defaultRuntimeConfig: ContinuationRuntimeConfig = {
  enabled: true,
  defaultDelayMs: 0,
  minDelayMs: 0,
  maxDelayMs: 1_000,
  maxChainLength: 4,
  costCapTokens: 500_000,
  maxDelegatesPerTurn: 5,
  maxPendingWork: 32,
  crossSessionTargeting: "disabled",
};

function delegate(
  task: string,
  overrides?: Partial<SessionPostCompactionDelegate>,
): SessionPostCompactionDelegate {
  return {
    task,
    createdAt: overrides?.createdAt ?? 1,
    ...(overrides?.firstArmedAt != null ? { firstArmedAt: overrides.firstArmedAt } : {}),
    ...(overrides?.silent != null ? { silent: overrides.silent } : {}),
    ...(overrides?.silentWake != null ? { silentWake: overrides.silentWake } : {}),
    ...(overrides?.traceparent
      ? {
          traceparent: overrides.traceparent,
          traceparentProvenance: overrides.traceparentProvenance ?? ("internal" as const),
        }
      : {}),
    ...(overrides?.model ? { model: overrides.model } : {}),
  };
}

function createFollowupRun(overrides?: {
  abortSignal?: AbortSignal;
  workspaceDir?: string;
  originatingChannel?: FollowupRun["originatingChannel"];
  originatingAccountId?: string;
  originatingTo?: string;
  originatingThreadId?: string | number;
}): FollowupRun {
  return {
    prompt: "hello",
    enqueuedAt: 1,
    ...(overrides?.abortSignal ? { abortSignal: overrides.abortSignal } : {}),
    originatingChannel: overrides?.originatingChannel,
    originatingAccountId: overrides?.originatingAccountId,
    originatingTo: overrides?.originatingTo,
    originatingThreadId: overrides?.originatingThreadId,
    run: {
      agentId: "main",
      agentDir: "/tmp/agent",
      sessionId: "session",
      sessionKey: "main",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: overrides?.workspaceDir ?? "/tmp/workspace",
      config: cfg,
      provider: "anthropic",
      model: "claude",
      timeoutMs: 1_000,
      blockReplyBreak: "message_end",
    },
  };
}

function createDispatchDeps(options?: {
  staged?: SessionPostCompactionDelegate[];
  rejectEnqueueAt?: number;
  runtimeConfig?: ContinuationRuntimeConfig;
  now?: number;
}) {
  const enqueueSystemEvent = vi.fn();
  const log = vi.fn();
  const resolveContinuationRuntimeConfig = vi.fn(
    () => options?.runtimeConfig ?? defaultRuntimeConfig,
  );
  const enqueuePostCompactionDelegateDelivery = vi.fn(async ({ sequence }) => {
    if (options?.rejectEnqueueAt === sequence) {
      throw new Error("queue write failed");
    }
    return `queue-${sequence}`;
  });
  const drainPostCompactionDelegateDeliveries = vi.fn(async () => undefined);
  const releasePostCompactionDelegateToQueue = vi.fn<
    PostCompactionDelegateDispatchDeps["releasePostCompactionDelegateToQueue"]
  >(async ({ sequence }) => {
    if (options?.rejectEnqueueAt === sequence) {
      throw new Error("queue write failed");
    }
    return { released: true, entryId: `queue-${sequence}` };
  });
  const rejectPostCompactionDelegate = vi.fn(async () => true);
  const requeueReleasedPostCompactionDelegate = vi.fn<
    PostCompactionDelegateDispatchDeps["requeueReleasedPostCompactionDelegate"]
  >(async () => "missing");
  const stagePostCompactionDelegate = vi.fn();
  const deps: PostCompactionDelegateDispatchDeps = {
    consumeStagedPostCompactionDelegates: vi.fn(async () => options?.staged ?? []),
    releasePostCompactionDelegateToQueue,
    rejectPostCompactionDelegate,
    requeueReleasedPostCompactionDelegate,
    stagePostCompactionDelegate,
    drainPostCompactionDelegateDeliveries,
    enqueuePostCompactionDelegateDelivery,
    enqueueSystemEvent,
    log,
    now: vi.fn(() => options?.now ?? 1),
    resolveContinuationRuntimeConfig,
    resolveSessionAgentId: vi.fn(() => "main"),
  };
  return {
    deps,
    drainPostCompactionDelegateDeliveries,
    enqueuePostCompactionDelegateDelivery,
    enqueueSystemEvent,
    releasePostCompactionDelegateToQueue,
    log,
    rejectPostCompactionDelegate,
    requeueReleasedPostCompactionDelegate,
    resolveContinuationRuntimeConfig,
    stagePostCompactionDelegate,
  };
}

/** Delivery-time clock every `createDeliveryDeps()` mock reports. */
const DELIVERY_NOW_MS = 1_700_000_000_000;
const SOURCE_SESSION_ID = "session";
const SOURCE_LIFECYCLE_REVISION = "lifecycle";

function createQueuedEntry(
  overrides?: Partial<QueuedPostCompactionDelegateDelivery>,
): QueuedPostCompactionDelegateDelivery {
  return {
    id: "queue-1",
    kind: "postCompactionDelegate",
    sessionKey: "main",
    sourceSessionId: SOURCE_SESSION_ID,
    sourceLifecycleRevision: SOURCE_LIFECYCLE_REVISION,
    task: "queued delegate",
    // Armed at the delivery clock: an entry stamped at epoch 1 would be ~54
    // years old and would terminalize on the RFC §4.4 stale gate instead of
    // exercising the guard under test.
    createdAt: DELIVERY_NOW_MS,
    firstArmedAt: DELIVERY_NOW_MS,
    enqueuedAt: DELIVERY_NOW_MS,
    retryCount: 0,
    childRunId: firstAttemptRunId(overrides?.sourceFlowId ?? overrides?.id ?? "queue-1"),
    ...overrides,
    ...(overrides?.traceparent && overrides.traceparentProvenance === undefined
      ? { traceparentProvenance: "internal" as const }
      : {}),
  };
}

function deriveTestContinuationChildSessionKey(agentId: string, flowId: string): string {
  const digest = crypto.createHash("sha256").update(flowId).digest("hex").slice(0, 32);
  return `agent:${agentId}:subagent:continuation-${digest}`;
}

/** The first attempt key a release records for `recordId` (RFC §5.4.4). */
function firstAttemptRunId(recordId: string): string {
  return formatContinuationChildRunId(recordId, 1);
}

function createDeliveryDeps(params: {
  storePath: string;
  runtimeConfig?: Partial<ContinuationRuntimeConfig>;
  /** Pre-existing accepted-hop marker on the source row, as a replay would see. */
  reservedChainState?: ChainState;
  spawnStatus?: "accepted" | "forbidden" | "error";
  spawnError?: Error;
}) {
  const enqueueSystemEvent = vi.fn();
  const log = vi.fn();
  const spawnSubagentDirect = vi.fn(async () => {
    if (params.spawnError) {
      throw params.spawnError;
    }
    const status = params.spawnStatus ?? "accepted";
    return status === "accepted" ? { status, context: "isolated" as const } : { status };
  });
  const markPendingDelegateSpawnAccepted = vi.fn(async () => true);
  const failReleasedPostCompactionDelegate = vi.fn(async () => true);
  // Mirrors the real store: the marker write bumps the custody revision, and a
  // record that already carries a marker returns that same hop on every replay.
  const reserveAcceptedPostCompactionChainHop = vi.fn(
    async (
      flowRef: { flowId?: string; expectedRevision?: number },
      plannedChainState: ChainState,
    ) => ({
      chainState: params.reservedChainState ?? plannedChainState,
      expectedRevision:
        flowRef.expectedRevision === undefined ? undefined : flowRef.expectedRevision + 1,
    }),
  );
  // No registry row exists under any attempt key in this suite (RFC §5.4.4).
  const readAdmissionEvidence = vi.fn<PostCompactionDelegateDeliveryDeps["readAdmissionEvidence"]>(
    async () => ({ kind: "none" }),
  );
  const markAttemptStarted = vi.fn<PostCompactionDelegateDeliveryDeps["markAttemptStarted"]>(
    async () => undefined,
  );
  const enqueueInterruptedNotice = vi.fn<
    PostCompactionDelegateDeliveryDeps["enqueueInterruptedNotice"]
  >(async () => undefined);
  const deps: PostCompactionDelegateDeliveryDeps = {
    enqueueSystemEvent,
    getRuntimeConfig: vi.fn(() => cfg),
    loadSessionEntry: vi.fn(({ storePath, sessionKey }) =>
      sessionAccessorModule.loadSessionEntry({ storePath, sessionKey }),
    ),
    log,
    now: vi.fn(() => DELIVERY_NOW_MS),
    patchSessionEntryCore: sessionAccessorModule.patchSessionEntryCore,
    resolveContinuationRuntimeConfig: vi.fn(() => ({
      ...defaultRuntimeConfig,
      ...params.runtimeConfig,
    })),
    resolveSessionAgentId: vi.fn(() => "main"),
    resolveSessionStorePathCore: vi.fn(() => params.storePath),
    spawnSubagentDirect,
    revalidatePendingDelegateForSpawn: vi.fn(async () => ({ allowed: true }) as const),
    markPendingDelegateSpawnAccepted,
    failReleasedPostCompactionDelegate,
    reserveAcceptedPostCompactionChainHop,
    readAdmissionEvidence,
    markAttemptStarted,
    enqueueInterruptedNotice,
  };
  return {
    deps,
    enqueueInterruptedNotice,
    markAttemptStarted,
    readAdmissionEvidence,
    enqueueSystemEvent,
    log,
    failReleasedPostCompactionDelegate,
    markPendingDelegateSpawnAccepted,
    reserveAcceptedPostCompactionChainHop,
    spawnSubagentDirect,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function seedSessionStore(
  storePath: string,
  store: Record<string, SessionEntry>,
): Promise<void> {
  await Promise.all(
    Object.entries(store).map(async ([sessionKey, entry]) => {
      await sessionAccessorModule.upsertSessionEntryCore(
        { storePath, sessionKey },
        {
          ...(entry.sessionId === SOURCE_SESSION_ID && entry.lifecycleRevision === undefined
            ? { lifecycleRevision: SOURCE_LIFECYCLE_REVISION }
            : {}),
          ...entry,
        },
      );
    }),
  );
}

function readSessionStore(storePath: string): Record<string, SessionEntry> {
  return Object.fromEntries(
    sessionAccessorModule
      .listSessionEntriesCore({ storePath })
      .map(({ sessionKey, entry }) => [sessionKey, entry]),
  );
}

afterEach(() => {
  closeRetainedOpenClawStateReadConnections();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  stateDirs.cleanup();
  mockRegistryState.acceptedChildSessionKeys.clear();
  sessionStoreModule.clearSessionStoreCacheForTest();
});

const splitLintUse = [
  enqueuePostCompactionDelegateDeliveryQueue,
  loadPendingSessionDelivery,
  persistPendingPostCompactionDelegates,
  takePendingPostCompactionDelegates,
  buildPostCompactionLifecycleEvent,
  drainPostCompactionDelegateDeliveriesDispatch,
  deriveTestContinuationChildSessionKey,
];
void splitLintUse;

describe("post-compaction delegate dispatch extraction", () => {
  it("releases staged custody source ids into queued post-compaction deliveries", async () => {
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      pendingPostCompactionDelegates: [],
    };
    const { deps, enqueuePostCompactionDelegateDelivery, releasePostCompactionDelegateToQueue } =
      createDispatchDeps({
        staged: [
          {
            ...delegate("staged from custody"),
            flowId: "pc-flow-source",
            expectedRevision: 4,
          },
        ],
      });

    const result = await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 3,
        followupRun: createFollowupRun(),
        postCompactionDelegatesToPreserve: [],
        sessionEntry,
        sessionKey: "main",
      },
      deps,
    );
    await flushMicrotasks();

    expect(result).toEqual({ queuedDelegates: 1, droppedDelegates: 0 });
    // A claimed custody record is released (queue insert plus handoff in one
    // commit), never enqueued as a plain session-store delegate.
    expect(enqueuePostCompactionDelegateDelivery).not.toHaveBeenCalled();
    expect(releasePostCompactionDelegateToQueue).toHaveBeenCalledTimes(1);
    expect(
      expectDefined(
        releasePostCompactionDelegateToQueue.mock.calls.at(0)?.at(0),
        "released delegate delivery",
      ).delegate,
    ).toMatchObject({
      task: "staged from custody",
      flowId: "pc-flow-source",
      expectedRevision: 4,
    });
  });

  it("preserves delegate-specific traceparent over request_compaction traceparent", async () => {
    const delegateTraceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      pendingPostCompactionDelegates: [delegate("persisted", { traceparent: delegateTraceparent })],
    };
    const preserve: SessionPostCompactionDelegate[] = [];
    const { deps, enqueuePostCompactionDelegateDelivery } = createDispatchDeps();

    await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 9,
        followupRun: createFollowupRun(),
        postCompactionDelegatesToPreserve: preserve,
        releaseTraceparent: VALID_TRACEPARENT,
        sessionEntry,
        sessionKey: "main",
      },
      deps,
    );
    await flushMicrotasks();

    expect(enqueuePostCompactionDelegateDelivery.mock.calls[0]?.[0]).toMatchObject({
      delegate: expect.objectContaining({
        traceparent: delegateTraceparent,
        traceparentProvenance: "internal",
      }),
    });
  });

  it("replaces an unmarked persisted traceparent with the internal release context", async () => {
    const attackerTraceparent = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01";
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      pendingPostCompactionDelegates: [
        { task: "persisted", createdAt: 1, traceparent: attackerTraceparent },
      ],
    };
    const { deps, enqueuePostCompactionDelegateDelivery } = createDispatchDeps();

    await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 9,
        followupRun: createFollowupRun(),
        postCompactionDelegatesToPreserve: [],
        releaseTraceparent: VALID_TRACEPARENT,
        sessionEntry,
        sessionKey: "main",
      },
      deps,
    );
    await flushMicrotasks();

    const queuedDelegate = enqueuePostCompactionDelegateDelivery.mock.calls[0]?.[0]?.delegate;
    expect(queuedDelegate).toMatchObject({
      traceparent: VALID_TRACEPARENT,
      traceparentProvenance: "internal",
    });
    expect(queuedDelegate?.traceparent).not.toBe(attackerTraceparent);
  });

  it("restores extracted delegates when cancellation wins during persisted-state loading", async () => {
    await withTestDir(
      { prefix: "openclaw-post-compaction-extraction-cancel-" },
      async (tempDir) => {
        const storePath = path.join(tempDir, "sessions.json");
        const persistedDelegate = delegate("persisted while extraction waits");
        const sessionEntry: SessionEntry = {
          sessionId: "session",
          updatedAt: 1,
          pendingPostCompactionDelegates: [persistedDelegate],
        };
        await seedSessionStore(storePath, { main: sessionEntry });

        const abort = new AbortController();
        const extractionStarted = createDeferred();
        const releaseExtraction = createDeferred();
        const originalPatchSessionEntryCore = sessionAccessorModule.patchSessionEntryCore;
        const patchSpy = vi
          .spyOn(sessionAccessorModule, "patchSessionEntryCore")
          .mockImplementationOnce(async (...args) => {
            extractionStarted.resolve();
            await releaseExtraction.promise;
            return originalPatchSessionEntryCore(...args);
          });
        const claimedDelegate: SessionPostCompactionDelegate = {
          ...delegate("claimed while extraction waits"),
          flowId: "flow-extraction-cancelled",
          expectedRevision: 7,
        };
        const {
          deps,
          enqueuePostCompactionDelegateDelivery,
          releasePostCompactionDelegateToQueue,
          requeueReleasedPostCompactionDelegate,
        } = createDispatchDeps({ staged: [claimedDelegate] });
        requeueReleasedPostCompactionDelegate.mockImplementation(async (candidate) =>
          candidate.flowId === claimedDelegate.flowId ? "requeued" : "missing",
        );

        try {
          const pending = dispatchPostCompactionDelegates(
            {
              cfg,
              compactionCount: 1,
              followupRun: createFollowupRun({ abortSignal: abort.signal }),
              postCompactionDelegatesToPreserve: [],
              sessionEntry,
              sessionKey: "main",
              storePath,
            },
            deps,
          );
          await extractionStarted.promise;
          abort.abort("originating turn cancelled");
          releaseExtraction.resolve();

          await expect(pending).resolves.toEqual({ queuedDelegates: 0, droppedDelegates: 0 });
        } finally {
          patchSpy.mockRestore();
        }

        expect(requeueReleasedPostCompactionDelegate).toHaveBeenCalledWith(
          expect.objectContaining(claimedDelegate),
        );
        expect(releasePostCompactionDelegateToQueue).not.toHaveBeenCalled();
        expect(enqueuePostCompactionDelegateDelivery).not.toHaveBeenCalled();
        expect(
          sessionAccessorModule.loadSessionEntry({ storePath, sessionKey: "main" })
            ?.pendingPostCompactionDelegates,
        ).toEqual([normalizePostCompactionDelegate(persistedDelegate)]);
      },
    );
  });

  it("surfaces persisted post-compaction delegate load failures without clearing local pending delegates", async () => {
    await withTestDir({ prefix: "openclaw-post-compaction-dispatch-fail-" }, async (tempDir) => {
      const blockerPath = path.join(tempDir, "not-a-directory");
      await fs.writeFile(blockerPath, "blocks sqlite parent directory", "utf-8");
      const storePath = path.join(blockerPath, "sessions.json");
      const sessionEntry: SessionEntry = {
        sessionId: "session",
        updatedAt: 1,
        pendingPostCompactionDelegates: [delegate("persisted")],
      };
      const { deps, enqueueSystemEvent, log } = createDispatchDeps();

      const result = await dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 1,
          followupRun: createFollowupRun(),
          postCompactionDelegatesToPreserve: [],
          sessionEntry,
          sessionKey: "main",
          storePath,
        },
        deps,
      );

      expect(result).toEqual({ queuedDelegates: 0, droppedDelegates: 0 });
      expect(sessionEntry.pendingPostCompactionDelegates).toEqual([delegate("persisted")]);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("Failed to load post-compaction delegates for main:"),
      );
      expect(enqueueSystemEvent).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to load persisted post-compaction delegates for this session:",
        ),
        { sessionKey: MAIN_QUEUE_KEY },
      );
    });
  });

  it("caps queued delegates at maxDelegatesPerTurn and drops the overflow", async () => {
    const sessionEntry: SessionEntry = { sessionId: "session", updatedAt: 1 };
    const preserve: SessionPostCompactionDelegate[] = [];
    const { deps, enqueuePostCompactionDelegateDelivery, log } = createDispatchDeps({
      staged: [
        delegate("a"),
        delegate("b"),
        delegate("c"),
        delegate("d"),
        delegate("e"),
        delegate("f"),
        delegate("g"),
      ],
      runtimeConfig: { ...defaultRuntimeConfig, maxDelegatesPerTurn: 5 },
    });

    const result = await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 1,
        followupRun: createFollowupRun(),
        postCompactionDelegatesToPreserve: preserve,
        sessionEntry,
        sessionKey: "main",
      },
      deps,
    );

    expect(result).toEqual({ queuedDelegates: 5, droppedDelegates: 2 });
    expect(enqueuePostCompactionDelegateDelivery).toHaveBeenCalledTimes(5);
    expect(
      enqueuePostCompactionDelegateDelivery.mock.calls.map((call) => call[0].delegate.task),
    ).toEqual(["a", "b", "c", "d", "e"]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("2 over maxDelegatesPerTurn budget (5, bracketOffset=0)"),
    );
    expect(preserve).toEqual([]);
  });

  it("drops stale delegates using stable firstArmedAt age", async () => {
    const now = 1_700_000_000_000;
    const staleFirstArmedAt = now - 8 * 24 * 60 * 60 * 1000;
    const sessionEntry: SessionEntry = { sessionId: "session", updatedAt: 1 };
    const preserve: SessionPostCompactionDelegate[] = [];
    const { deps, enqueuePostCompactionDelegateDelivery, log } = createDispatchDeps({
      staged: [
        delegate("stale", {
          createdAt: now,
          firstArmedAt: staleFirstArmedAt,
        }),
        delegate("fresh", {
          createdAt: now,
          firstArmedAt: now - 60_000,
        }),
      ],
      now,
    });

    const result = await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 1,
        followupRun: createFollowupRun(),
        postCompactionDelegatesToPreserve: preserve,
        sessionEntry,
        sessionKey: "main",
      },
      deps,
    );

    expect(result).toEqual({ queuedDelegates: 1, droppedDelegates: 1 });
    expect(enqueuePostCompactionDelegateDelivery).toHaveBeenCalledTimes(1);
    expect(enqueuePostCompactionDelegateDelivery.mock.calls[0]?.[0].delegate).toMatchObject({
      task: "fresh",
      firstArmedAt: now - 60_000,
    });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Post-compaction delegate dropped as stale for main"),
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`firstArmedAt=${staleFirstArmedAt}`));
  });

  // RFC §4.4: a dropped claim fails visibly.
  it.each([
    { name: "stale", maxDelegatesPerTurn: 5, firstArmedAtOffsetMs: 8 * 86_400_000 },
    { name: "over budget", maxDelegatesPerTurn: 0, firstArmedAtOffsetMs: 60_000 },
  ])(
    "terminalizes custody claims dropped as $name",
    async ({ firstArmedAtOffsetMs, maxDelegatesPerTurn }) => {
      const now = 1_700_000_000_000;
      const managedDelegate: SessionPostCompactionDelegate = {
        task: "managed drop",
        createdAt: now,
        firstArmedAt: now - firstArmedAtOffsetMs,
        flowId: "flow-managed-drop",
        expectedRevision: 7,
      };
      const { deps, releasePostCompactionDelegateToQueue, rejectPostCompactionDelegate } =
        createDispatchDeps({
          staged: [managedDelegate],
          runtimeConfig: { ...defaultRuntimeConfig, maxDelegatesPerTurn },
          now,
        });

      const result = await dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 1,
          followupRun: createFollowupRun(),
          postCompactionDelegatesToPreserve: [],
          sessionEntry: { sessionId: "session", updatedAt: 1 },
          sessionKey: "main",
        },
        deps,
      );

      expect(result).toEqual({ queuedDelegates: 0, droppedDelegates: 1 });
      expect(rejectPostCompactionDelegate).toHaveBeenCalledWith(
        expect.objectContaining(managedDelegate),
        expect.stringContaining("Post-compaction delegate rejected"),
      );
      expect(releasePostCompactionDelegateToQueue).not.toHaveBeenCalled();
    },
  );

  it("reduces compaction budget by one when a bracket delegate was already spawned this turn", async () => {
    const sessionEntry: SessionEntry = { sessionId: "session", updatedAt: 1 };
    const preserve: SessionPostCompactionDelegate[] = [];
    const { deps, enqueuePostCompactionDelegateDelivery } = createDispatchDeps({
      staged: [delegate("a"), delegate("b"), delegate("c"), delegate("d"), delegate("e")],
      runtimeConfig: { ...defaultRuntimeConfig, maxDelegatesPerTurn: 5 },
    });

    const result = await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 1,
        continuationSignalKind: "delegate",
        followupRun: createFollowupRun(),
        postCompactionDelegatesToPreserve: preserve,
        sessionEntry,
        sessionKey: "main",
      },
      deps,
    );

    expect(result).toEqual({ queuedDelegates: 4, droppedDelegates: 1 });
    expect(enqueuePostCompactionDelegateDelivery).toHaveBeenCalledTimes(4);
  });

  it("does not enqueue any delegate when the bracket offset zeros the budget", async () => {
    const sessionEntry: SessionEntry = { sessionId: "session", updatedAt: 1 };
    const preserve: SessionPostCompactionDelegate[] = [];
    const { deps, enqueuePostCompactionDelegateDelivery } = createDispatchDeps({
      staged: [delegate("a"), delegate("b")],
      runtimeConfig: { ...defaultRuntimeConfig, maxDelegatesPerTurn: 1 },
    });

    const result = await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 1,
        continuationSignalKind: "delegate",
        followupRun: createFollowupRun(),
        postCompactionDelegatesToPreserve: preserve,
        sessionEntry,
        sessionKey: "main",
      },
      deps,
    );

    expect(result).toEqual({ queuedDelegates: 0, droppedDelegates: 2 });
    expect(enqueuePostCompactionDelegateDelivery).not.toHaveBeenCalled();
  });

  // Contract change (RFC §4.4): each claimed record's release is one commit
  // (queue insert plus handoff), so there is no separate batch finalization;
  // every release still settles before any failure is preserved.
  it("settles every release before preserving failures", async () => {
    const sessionEntry: SessionEntry = { sessionId: "session", updatedAt: 1 };
    const preserve: SessionPostCompactionDelegate[] = [];
    const {
      deps,
      enqueuePostCompactionDelegateDelivery,
      releasePostCompactionDelegateToQueue,
      requeueReleasedPostCompactionDelegate,
      log,
    } = createDispatchDeps({
      staged: [
        { ...delegate("first"), flowId: "flow-first" },
        { ...delegate("second"), flowId: "flow-second" },
      ],
      rejectEnqueueAt: 1,
    });

    const result = await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 1,
        followupRun: createFollowupRun(),
        postCompactionDelegatesToPreserve: preserve,
        sessionEntry,
        sessionKey: "main",
      },
      deps,
    );

    expect(result).toEqual({ queuedDelegates: 1, droppedDelegates: 1 });
    expect(enqueuePostCompactionDelegateDelivery).not.toHaveBeenCalled();
    expect(releasePostCompactionDelegateToQueue).toHaveBeenCalledTimes(2);
    expect(
      releasePostCompactionDelegateToQueue.mock.calls.map(([call]) => call.delegate),
    ).toMatchObject([
      { task: "first", flowId: "flow-first" },
      { task: "second", flowId: "flow-second" },
    ]);
    expect(sessionEntry.pendingPostCompactionDelegates).toEqual([
      normalizePostCompactionDelegate(delegate("second")),
    ]);
    // Only the release that did not commit is preserved, after every release settled.
    expect(requeueReleasedPostCompactionDelegate.mock.calls).toEqual([
      [expect.objectContaining({ task: "second", flowId: "flow-second" })],
    ]);
    expect(Math.max(...releasePostCompactionDelegateToQueue.mock.invocationCallOrder)).toBeLessThan(
      requeueReleasedPostCompactionDelegate.mock.invocationCallOrder[0]!,
    );
    expect(preserve).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      "Failed to enqueue post-compaction delegate for main (re-staged): Error: queue write failed",
    );
  });

  it("charges chain count only after queued delivery spawns successfully", async () => {
    await withTestDir({ prefix: "openclaw-post-compaction-delivery-" }, async (tempDir) => {
      const storePath = path.join(tempDir, "sessions.json");
      await seedSessionStore(storePath, { main: { sessionId: "session", updatedAt: Date.now() } });
      const { deps, enqueueSystemEvent, spawnSubagentDirect } = createDeliveryDeps({ storePath });

      await deliverQueuedPostCompactionDelegate(
        {
          entry: createQueuedEntry({
            deliveryContext: {
              channel: "discord",
              to: "channel",
              accountId: "account",
              threadId: "thread",
            },
          }),
        },
        deps,
      );

      const stored = readSessionStore(storePath);
      expect(Object.values(stored).some((entry) => entry.continuationChainCount === 1)).toBe(true);
      expect(spawnSubagentDirect).toHaveBeenCalledWith(
        expect.objectContaining({
          task: "[continuation:post-compaction] [continuation:chain-hop:1] Compaction finished. Here is the handoff the sender staged. Return the requested result: queued delegate",
          silentAnnounce: true,
          wakeOnReturn: true,
          drainsContinuationDelegateQueue: true,
          continuationDelegateFlowId: "queue-1",
          continuationChainState: expect.objectContaining({ count: 1, tokens: 0 }),
        }),
        expect.objectContaining({
          agentSessionKey: "main",
          agentChannel: "discord",
          agentAccountId: "account",
          agentTo: "channel",
          agentThreadId: "thread",
        }),
      );
      expect(enqueueSystemEvent).toHaveBeenCalledWith(
        "[continuation:compaction-delegate-spawned] Delegate dispatched after compaction. Task: queued delegate",
        { sessionKey: MAIN_QUEUE_KEY },
      );
    });
  });
});
