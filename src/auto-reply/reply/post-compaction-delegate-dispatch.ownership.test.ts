import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { SessionEntry, SessionPostCompactionDelegate } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadPendingSessionDeliveries } from "../../infra/session-delivery-queue-storage.js";
import {
  deleteContinuationRecord,
  updateContinuationRecords,
} from "../continuation/custody/custody-store.js";
import {
  listCustodyRecordsForTest,
  readCustodyRecordForTest,
  useContinuationCustodyTestState,
} from "../continuation/custody/custody.test-support.js";
import {
  consumeStagedPostCompactionDelegates,
  releaseStagedPostCompactionDelegateToQueue,
  requeueReleasedPostCompactionDelegate,
  stagePostCompactionDelegate,
} from "../continuation/delegate-store-post-compaction.js";
import { captureContinuationQueueContext } from "../continuation/queue-context.js";
import type { ContinuationRuntimeConfig } from "../continuation/types.js";
import { enqueueQueueEntryInterruptedNotice } from "./post-compaction-delegate-acceptance.js";
import {
  dispatchPostCompactionDelegates,
  type PostCompactionDelegateDispatchDeps,
} from "./post-compaction-delegate-dispatch.js";
import type { FollowupRun } from "./queue/types.js";

const mainThreadOwnerRead = vi.hoisted(() => ({ refuse: false }));
const authorityCapture = vi.hoisted(() => ({ refuse: false }));
const scheduleSessionDeliveryMock = vi.hoisted(() => vi.fn());

// mock-isolation: Delivery timers are recorded without arming the process-wide scheduler.
vi.mock("../../infra/session-delivery-queue-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/session-delivery-queue-runtime.js")>()),
  scheduleSessionDelivery: scheduleSessionDeliveryMock,
}));
const workerOwnerRead = vi.hoisted(() => ({
  refuse: false,
  during: undefined as (() => void) | undefined,
}));

vi.mock("../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../config/sessions/session-entry-read-runtime.js")>();
  return {
    ...actual,
    readSessionEntryWithOwnerAbsenceInWorker: async (
      ...args: Parameters<typeof actual.readSessionEntryWithOwnerAbsenceInWorker>
    ) => {
      workerOwnerRead.during?.();
      if (workerOwnerRead.refuse) {
        throw new Error("session worker is unavailable");
      }
      return await actual.readSessionEntryWithOwnerAbsenceInWorker(...args);
    },
  };
});

vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: Parameters<typeof actual.loadSessionEntry>) => {
      if (mainThreadOwnerRead.refuse) {
        throw new Error("PostgreSQL connections must run in a worker");
      }
      return actual.loadSessionEntry(...args);
    },
    captureSessionRecipientAuthority: async (
      ...args: Parameters<typeof actual.captureSessionRecipientAuthority>
    ) => {
      if (authorityCapture.refuse) {
        throw new Error("session authority read failed");
      }
      return await actual.captureSessionRecipientAuthority(...args);
    },
  };
});

const cfg: OpenClawConfig = {};
const runtimeConfig: ContinuationRuntimeConfig = {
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

useContinuationCustodyTestState();

afterEach(() => {
  mainThreadOwnerRead.refuse = false;
  authorityCapture.refuse = false;
  scheduleSessionDeliveryMock.mockReset();
  workerOwnerRead.refuse = false;
  workerOwnerRead.during = undefined;
});

function delegate(task: string): SessionPostCompactionDelegate {
  return { task, createdAt: 1 };
}

function followupRun(abortSignal?: AbortSignal): FollowupRun {
  return {
    prompt: "hello",
    enqueuedAt: 1,
    ...(abortSignal ? { abortSignal } : {}),
    run: {
      agentId: "main",
      agentDir: "/tmp/agent",
      sessionId: "session",
      sessionKey: "main",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp/workspace",
      config: cfg,
      provider: "anthropic",
      model: "claude",
      timeoutMs: 1_000,
      blockReplyBreak: "message_end",
    },
  };
}

/**
 * A concurrent owner's write on the claimed record: one real custody commit at
 * the claim revision. Returns the revision the record advanced to.
 */
async function advanceClaimedRecord(
  claimed: Pick<SessionPostCompactionDelegate, "flowId" | "expectedRevision">,
  ownerSessionKey: string,
  phase: string,
): Promise<number> {
  const expectedRevision = expectDefined(claimed.expectedRevision, "claimed revision");
  const advanced = await updateContinuationRecords(
    [
      {
        recordId: expectDefined(claimed.flowId, "claimed flow id"),
        ownerSessionKey,
        expectedRevision,
        patch: { phase },
      },
    ],
    { now: Date.now() },
  );
  if (advanced.outcome !== "applied") {
    throw new Error(`concurrent owner write did not apply: ${advanced.outcome}`);
  }
  const revision = expectDefined(advanced.records[0], "advanced record").revision;
  expect(revision).toBe(expectedRevision + 1);
  return revision;
}

function createOwnerDeps(params?: {
  abortAfterClaim?: AbortController;
}): PostCompactionDelegateDispatchDeps {
  return {
    consumeStagedPostCompactionDelegates: async (sessionKey) => {
      const claimed = await consumeStagedPostCompactionDelegates(sessionKey);
      params?.abortAfterClaim?.abort("originating turn cancelled");
      return claimed;
    },
    requeueReleasedPostCompactionDelegate,
    stagePostCompactionDelegate,
    releasePostCompactionDelegateToQueue: vi.fn(releaseStagedPostCompactionDelegateToQueue),
    drainPostCompactionDelegateDeliveries: vi.fn(async () => undefined),
    enqueuePostCompactionDelegateDelivery: vi.fn(async ({ sequence }) => `queue-${sequence}`),
    enqueueSystemEvent: vi.fn(),
    log: vi.fn(),
    now: vi.fn(() => 1),
    resolveContinuationRuntimeConfig: vi.fn(() => runtimeConfig),
    resolveSessionAgentId: vi.fn(() => "main"),
  };
}

describe("post-compaction delegate cancellation ownership", () => {
  it("refuses a staged delegate when its source session owner is unavailable", async () => {
    const sessionKey = "agent:main:missing-source-owner";
    const recordId = (
      await stagePostCompactionDelegate(sessionKey, delegate("keep this delegate staged"))
    ).recordId;
    const deps = createOwnerDeps();

    await expect(
      dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 1,
          followupRun: followupRun(),
          postCompactionDelegatesToPreserve: [],
          sessionKey,
        },
        deps,
      ),
    ).rejects.toThrow("Post-compaction delegate source session owner is unavailable.");

    expect(await readCustodyRecordForTest(recordId)).toMatchObject({ recordId, status: "running" });
  });

  // A PostgreSQL Gateway refuses session store reads on its main thread.
  it.each([
    { name: "allowed", refuse: false },
    { name: "refused", refuse: true },
  ])(
    "queues the ownerless source's owner fact with main-thread reads $name",
    async ({ refuse }) => {
      const sessionKey = "agent:main:ownerless-source";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: "session", updatedAt: 1 },
      );
      await stagePostCompactionDelegate(sessionKey, delegate("carry the owner fact"));
      const deps = createOwnerDeps();
      mainThreadOwnerRead.refuse = refuse;

      await expect(
        dispatchPostCompactionDelegates(
          {
            cfg,
            compactionCount: 1,
            followupRun: followupRun(),
            postCompactionDelegatesToPreserve: [],
            sessionEntry: { sessionId: "session", updatedAt: 1 },
            sessionKey,
          },
          deps,
        ),
      ).resolves.toEqual({ queuedDelegates: 1, droppedDelegates: 0 });

      const [queued, ...rest] = await loadPendingSessionDeliveries(
        captureContinuationQueueContext(),
      );
      expect(rest).toEqual([]);
      expect(queued).toMatchObject({ sourceSessionId: "session", sourceOwnerAbsent: true });
      expect(queued).not.toHaveProperty("sourceLifecycleRevision");
    },
  );

  it("re-stages an ownerless source's delegate while its owner is unreadable, then queues the owner fact", async () => {
    const sessionKey = "agent:main:unreadable-source";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: "session", updatedAt: 1 },
    );
    await stagePostCompactionDelegate(sessionKey, delegate("wait for the owner fact"));
    const dispatch = async () =>
      await dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 1,
          followupRun: followupRun(),
          postCompactionDelegatesToPreserve: [],
          sessionEntry: { sessionId: "session", updatedAt: 1 },
          sessionKey,
        },
        createOwnerDeps(),
      );

    workerOwnerRead.refuse = true;
    await expect(dispatch()).resolves.toEqual({ queuedDelegates: 0, droppedDelegates: 1 });
    await expect(loadPendingSessionDeliveries(captureContinuationQueueContext())).resolves.toEqual(
      [],
    );

    workerOwnerRead.refuse = false;
    await expect(dispatch()).resolves.toEqual({ queuedDelegates: 1, droppedDelegates: 0 });
    const queued = await loadPendingSessionDeliveries(captureContinuationQueueContext());
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ sourceSessionId: "session", sourceOwnerAbsent: true });

    const entry = expectDefined(queued[0], "queued post-compaction delegate");
    if (entry.kind !== "postCompactionDelegate") {
      throw new Error(`unexpected queue entry kind: ${entry.kind}`);
    }
    workerOwnerRead.refuse = true;
    await expect(enqueueQueueEntryInterruptedNotice({ entry })).rejects.toMatchObject({
      name: "SessionDeliveryDeferredError",
    });
    workerOwnerRead.refuse = false;
    authorityCapture.refuse = true;
    scheduleSessionDeliveryMock.mockClear();
    await enqueueQueueEntryInterruptedNotice({ entry });
    const notices = (await loadPendingSessionDeliveries(captureContinuationQueueContext())).filter(
      (pending) => pending.kind === "systemEvent",
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      expectedRequesterOccurrence: { sessionId: "session", ownerAbsent: true },
    });
    expect(scheduleSessionDeliveryMock.mock.calls.map(([entryId]) => entryId)).toEqual([
      notices[0]?.id,
    ]);
  });

  it("queues a delegate by its lifecycle revision when the owner is unreadable", async () => {
    const sessionKey = "agent:main:revisioned-source";
    const sessionEntry = { sessionId: "session", lifecycleRevision: "revision-1", updatedAt: 1 };
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, sessionEntry);
    await stagePostCompactionDelegate(sessionKey, delegate("the revision is enough"));
    workerOwnerRead.refuse = true;

    await expect(
      dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 1,
          followupRun: followupRun(),
          postCompactionDelegatesToPreserve: [],
          sessionEntry,
          sessionKey,
        },
        createOwnerDeps(),
      ),
    ).resolves.toEqual({ queuedDelegates: 1, droppedDelegates: 0 });
    const queued = await loadPendingSessionDeliveries(captureContinuationQueueContext());
    expect(queued[0]).toMatchObject({ sourceLifecycleRevision: "revision-1" });
    expect(queued[0]).not.toHaveProperty("sourceOwnerAbsent");
  });

  it("re-stages a delegate when the run is cancelled during the owner read", async () => {
    const sessionKey = "agent:main:cancelled-source";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: "session", updatedAt: 1 },
    );
    const staged = await stagePostCompactionDelegate(sessionKey, delegate("survive the abort"));
    const stagedStatus = (await readCustodyRecordForTest(staged.recordId))?.status;
    expect(stagedStatus).toBe("queued");
    const abort = new AbortController();
    workerOwnerRead.during = () => abort.abort();
    const deps = createOwnerDeps();

    await dispatchPostCompactionDelegates(
      {
        cfg,
        compactionCount: 1,
        followupRun: followupRun(abort.signal),
        postCompactionDelegatesToPreserve: [],
        sessionEntry: { sessionId: "session", updatedAt: 1 },
        sessionKey,
      },
      deps,
    );

    expect(abort.signal.aborted).toBe(true);
    expect(deps["releasePostCompactionDelegateToQueue"]).not.toHaveBeenCalled();
    await expect(loadPendingSessionDeliveries(captureContinuationQueueContext())).resolves.toEqual(
      [],
    );
    expect(await readCustodyRecordForTest(staged.recordId)).toMatchObject({ status: stagedStatus });
  });

  it("keeps a delegate exclusively custody-owned after a revision advance", async () => {
    const sessionKey = "agent:main:revision-advance";
    const recordId = (
      await stagePostCompactionDelegate(
        sessionKey,
        delegate("keep the advanced custody record authoritative"),
      )
    ).recordId;
    const abort = new AbortController();
    const sessionEntry: SessionEntry = { sessionId: "session", updatedAt: 1 };
    const deps = createOwnerDeps({ abortAfterClaim: abort });
    let advancedRevision: number | undefined;
    deps.requeueReleasedPostCompactionDelegate = async (claimed) => {
      advancedRevision = await advanceClaimedRecord(
        claimed,
        sessionKey,
        "Concurrent owner advanced the record",
      );
      return await requeueReleasedPostCompactionDelegate(claimed);
    };

    await expect(
      dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 1,
          followupRun: followupRun(abort.signal),
          postCompactionDelegatesToPreserve: [],
          sessionEntry,
          sessionKey,
        },
        deps,
      ),
    ).resolves.toEqual({ queuedDelegates: 0, droppedDelegates: 0 });

    expect(sessionEntry.pendingPostCompactionDelegates).toBeUndefined();
    // A cancelled release hands nothing off.
    expect(deps["releasePostCompactionDelegateToQueue"]).not.toHaveBeenCalled();
    expect(await listCustodyRecordsForTest({ ownerSessionKey: sessionKey })).toEqual([
      expect.objectContaining({
        recordId,
        status: "running",
        revision: expectDefined(advancedRevision, "advanced revision"),
        phase: "Concurrent owner advanced the record",
      }),
    ]);

    const retryDeps = createOwnerDeps();
    const retryEnqueue = vi.fn(async () => "queue");
    retryDeps.enqueuePostCompactionDelegateDelivery = retryEnqueue;
    await expect(
      dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 2,
          followupRun: followupRun(),
          postCompactionDelegatesToPreserve: [],
          sessionEntry,
          sessionKey,
        },
        retryDeps,
      ),
    ).resolves.toEqual({ queuedDelegates: 0, droppedDelegates: 0 });
    expect(retryEnqueue).not.toHaveBeenCalled();
    expect(retryDeps["releasePostCompactionDelegateToQueue"]).not.toHaveBeenCalled();
    expect(await readCustodyRecordForTest(recordId)).toMatchObject({
      status: "running",
      revision: advancedRevision,
      phase: "Concurrent owner advanced the record",
    });
  });

  // Contract change (RFC §4.4): the release is one commit (queue insert plus
  // handoff), so the separate finalization step, and its failure point, no
  // longer exist. The remaining failure point after a revision advance is the
  // preserve owner itself; a throw there must not leave a duplicate either.
  it("cannot leave a pending duplicate when preservation throws after a revision advance", async () => {
    const sessionKey = "agent:main:revision-advance-preserve-error";
    const recordId = (
      await stagePostCompactionDelegate(
        sessionKey,
        delegate("keep one owner across preservation failure"),
      )
    ).recordId;
    const abort = new AbortController();
    const sessionEntry: SessionEntry = { sessionId: "session", updatedAt: 1 };
    const deps = createOwnerDeps({ abortAfterClaim: abort });
    let advancedRevision: number | undefined;
    deps.requeueReleasedPostCompactionDelegate = async (claimed) => {
      advancedRevision = await advanceClaimedRecord(
        claimed,
        sessionKey,
        "Concurrent owner advanced before preservation",
      );
      throw new Error("preservation failed");
    };

    await expect(
      dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 1,
          followupRun: followupRun(abort.signal),
          postCompactionDelegatesToPreserve: [],
          sessionEntry,
          sessionKey,
        },
        deps,
      ),
    ).rejects.toThrow("preservation failed");

    expect(sessionEntry.pendingPostCompactionDelegates).toBeUndefined();
    expect(deps["releasePostCompactionDelegateToQueue"]).not.toHaveBeenCalled();
    expect(await readCustodyRecordForTest(recordId)).toMatchObject({
      status: "running",
      revision: expectDefined(advancedRevision, "advanced revision"),
      phase: "Concurrent owner advanced before preservation",
    });
  });

  it("preserves a delegate when its custody record is truly missing", async () => {
    const sessionKey = "agent:main:missing-source";
    const source = delegate("preserve work after source loss");
    const recordId = (await stagePostCompactionDelegate(sessionKey, source)).recordId;
    const abort = new AbortController();
    const sessionEntry: SessionEntry = { sessionId: "session", updatedAt: 1 };
    const deps = createOwnerDeps({ abortAfterClaim: abort });
    deps.requeueReleasedPostCompactionDelegate = async (claimed) => {
      const deleted = await deleteContinuationRecord({
        recordId: expectDefined(claimed.flowId, "claimed flow id"),
        ownerSessionKey: sessionKey,
        expectedRevision: expectDefined(claimed.expectedRevision, "claimed revision"),
      });
      expect(deleted.outcome).toBe("deleted");
      return await requeueReleasedPostCompactionDelegate(claimed);
    };

    await expect(
      dispatchPostCompactionDelegates(
        {
          cfg,
          compactionCount: 1,
          followupRun: followupRun(abort.signal),
          postCompactionDelegatesToPreserve: [],
          sessionEntry,
          sessionKey,
        },
        deps,
      ),
    ).resolves.toEqual({ queuedDelegates: 0, droppedDelegates: 0 });

    expect(await readCustodyRecordForTest(recordId)).toBeUndefined();
    expect(sessionEntry.pendingPostCompactionDelegates).toEqual([
      expect.objectContaining({
        task: source.task,
        recipientAuthorityBinding: expect.objectContaining({
          recipients: [
            expect.objectContaining({
              sessionKey,
              authority: expect.objectContaining({ state: "bound" }),
            }),
          ],
        }),
      }),
    ]);
    expect(sessionEntry.pendingPostCompactionDelegates?.[0]).not.toHaveProperty("flowId");
    expect(sessionEntry.pendingPostCompactionDelegates?.[0]).not.toHaveProperty("expectedRevision");
  });
});
