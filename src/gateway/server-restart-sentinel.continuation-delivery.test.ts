// Restart recovery of queued continuation deliveries: recipient authority and
// continuation return ownership.
// Register the shared module mocks before any module they replace is imported.
import "./server-restart-sentinel.mocks.test-harness.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../config/io.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  assignSessionOwner,
  captureSessionRecipientAuthority,
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { addSessionMember, removeSessionMember } from "../config/sessions/session-sharing-store.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { configureRestartSessionEventMocks } from "./server-restart-sentinel.test-support.js";
import * as restartUpdateRun from "./server-restart-update-run.js";

const { mocks } = await import("./server-restart-sentinel.mocks.test-harness.js");

const mainThreadOwnerRead = vi.hoisted(() => ({ refuse: false, calls: 0 }));

vi.mock("../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: Parameters<typeof actual.loadSessionEntry>) => {
      mainThreadOwnerRead.calls += 1;
      if (mainThreadOwnerRead.refuse) {
        throw new Error("PostgreSQL connections must run in a worker");
      }
      return actual.loadSessionEntry(...args);
    },
  };
});

const workerOwnerRead = vi.hoisted(() => ({
  refuse: false,
  stateDir: undefined as string | undefined,
}));

vi.mock("../config/sessions/session-entry-read-runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../config/sessions/session-entry-read-runtime.js")>();
  return {
    ...actual,
    readSessionEntryWithOwnerAbsenceInWorker: async (
      ...args: Parameters<typeof actual.readSessionEntryWithOwnerAbsenceInWorker>
    ) => {
      workerOwnerRead.stateDir = args[0].env?.OPENCLAW_STATE_DIR;
      if (workerOwnerRead.refuse) {
        throw new Error("session worker is unavailable");
      }
      return await actual.readSessionEntryWithOwnerAbsenceInWorker(...args);
    },
  };
});

vi.resetModules();

const { deliverQueuedSessionDelivery } = await import("./server-restart-sentinel.js");
const { resetGatewayWorkAdmission } = await import("../process/gateway-work-admission.js");
const actualRestartUpdateRun = await vi.importActual<
  typeof import("./server-restart-update-run.js")
>("./server-restart-update-run.js");
const { isSessionRecipientAuthorityCurrentInWorker: isActualSessionRecipientAuthorityCurrent } =
  await vi.importActual<typeof import("../config/sessions/session-recipient-authority-current.js")>(
    "../config/sessions/session-recipient-authority-current.js",
  );

let clock: ReturnType<typeof createGatewaySchedulerClock>;
let scheduler: ReturnType<typeof createTestGatewayScheduler>;
let testState: OpenClawTestState;

describe("restart recovery of queued continuation deliveries", () => {
  afterEach(async () => {
    clearRuntimeConfigSnapshot();
    await scheduler.stop();
    await closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    resetGatewayWorkAdmission();
    vi.useRealTimers();
    await testState.cleanup();
  });

  beforeEach(async () => {
    clock = createGatewaySchedulerClock();
    scheduler = createTestGatewayScheduler(clock.clock);
    vi.mocked(restartUpdateRun.finalizeRestartUpdateRun)
      .mockReset()
      .mockImplementation(actualRestartUpdateRun.finalizeRestartUpdateRun);
    testState = await createOpenClawTestState({
      label: "gateway-restart-sentinel",
      layout: "state-only",
    });
    // #169714: real session-store writes resolve their path from the published snapshot,
    // which applying the test state's env clears.
    setRuntimeConfigSnapshot({});
    resetGatewayWorkAdmission();
    vi.useRealTimers();
    mocks.queuedSessionDelivery = null;
    mocks.setInitialOutboundDelivery(null);
    mocks.dispatchGatewayMethodInProcess.mockReset();
    mocks.dispatchGatewayMethodInProcess.mockResolvedValue({
      status: "ok",
      result: {
        payloads: [{ text: "ready", mediaUrls: ["/tmp/proof.png"] }],
        deliveryStatus: { status: "sent" },
      },
    });
    mocks.readRestartSentinel.mockReset();
    mocks.readRestartSentinel.mockResolvedValue({
      version: 1,
      revision: 123,
      payload: {
        kind: "restart",
        status: "ok",
        ts: 123,
        sessionKey: "agent:main:main",
        deliveryContext: {
          channel: "whatsapp",
          to: "+15550002",
          accountId: "acct-2",
        },
      },
    });
    mocks.parseSessionThreadInfo.mockReset();
    mocks.parseSessionThreadInfo.mockReturnValue({ baseSessionKey: null, threadId: undefined });
    mocks.resolveSessionAgentId.mockReset().mockReturnValue("agent-from-key");
    mocks.loadSessionEntry.mockReset();
    mocks.loadSessionEntry.mockImplementation((sessionKey: string) => ({
      cfg: { commands: { ownerAllowFrom: ["+15550002"] } },
      agentId: "main",
      entry: { sessionId: sessionKey, updatedAt: 0 },
      store: {},
      storePath: "/tmp/sessions.json",
      canonicalKey: sessionKey,
      storeKeys: [sessionKey],
      legacyKey: undefined,
    }));
    // Worker session reads and plain-notice session events (#167113) read these rows.
    configureRestartSessionEventMocks(mocks as never);
    // Upstream's sentinel reads the command owner from the runtime config, not the row.
    vi.mocked(getRuntimeConfig).mockReturnValue({
      commands: { ownerAllowFrom: ["+15550002"] },
    } as never);
    mocks.isSessionRecipientAuthorityCurrent.mockReset().mockReturnValue(true);
    mocks.deliveryContextFromSession.mockReset();
    mocks.deliveryContextFromSession.mockReturnValue(undefined);
    mocks.getChannelPlugin.mockReset();
    mocks.getChannelPlugin.mockReturnValue(undefined);
    mocks.normalizeChannelId.mockClear();
    mocks.resolveOutboundTarget.mockReset();
    mocks.resolveOutboundTarget.mockReturnValue({ ok: true as const, to: "+15550002" });
    mocks.deliverOutboundPayloads.mockReset();
    mocks.deliverOutboundPayloads.mockResolvedValue([{ channel: "whatsapp", messageId: "msg-1" }]);
    mocks.enqueueDeliveryOnce.mockReset();
    mocks.enqueueDeliveryOnce.mockImplementation(async (_payload, id) => ({ id, created: true }));
    mocks.findDeliveryIntentOwner.mockReset();
    mocks.findDeliveryIntentOwner.mockResolvedValue(null);
    mocks.withStableDeliveryPreparation.mockReset();
    mocks.withStableDeliveryPreparation.mockImplementation(
      async (params: {
        id: string;
        run: (owner: {
          current: () => Promise<Record<string, unknown>>;
          beforeFirstModifier: () => Promise<void>;
          markPrepared: () => Promise<void>;
          markPublished: () => void;
        }) => Promise<unknown>;
      }) => ({
        status: "claimed",
        value: await params.run({
          current: async () => ({ id: params.id }),
          beforeFirstModifier: async () => {},
          markPrepared: async () => {},
          markPublished: () => {},
        }),
      }),
    );
    mocks.ackDelivery.mockClear();
    mocks.failDelivery.mockClear();
    mocks.failDeliveryAfterPlatformSend.mockClear();
    mocks.failDeliveryBeforePlatformSend.mockClear();
    mocks.failPendingDelivery.mockClear();
    mocks.loadPendingDelivery.mockReset();
    mocks.loadPendingDelivery.mockResolvedValue(null);
    mocks.drainPendingDeliveries.mockClear();
    mocks.reserveDeliveryAttempt.mockClear();
    mocks.withActiveDeliveryClaim.mockClear();
    mocks.enqueueSystemEvent.mockClear();
    mocks.requestContinuationWake.mockClear();
    mocks.enqueueSessionDelivery.mockClear();
    mocks.deferSessionDelivery.mockClear();
    mocks.failSessionDelivery.mockClear();
    mocks.mergeSessionDeliveryPreparedMediaBlocks.mockClear();
    mocks.markSessionDeliveryAttemptStarted.mockClear();
    mocks.markSessionDeliverySettlement.mockClear();
    mocks.appendAssistantMessageToSessionTranscript.mockReset();
    mocks.createManagedOutgoingMediaBlocks.mockReset();
    mocks.attachManagedOutgoingMediaToMessage.mockReset();
    mocks.enrichAssistantTranscriptMediaForRun.mockReset();
    mocks.removeCronRunContinuationSessionIfIdle.mockClear();
    mocks.settleCorrelatedSubagentDelivery.mockClear();
    mocks.loadPendingSessionDelivery.mockClear();
    mocks.drainPendingSessionDelivery.mockClear();
    mocks.recoverPendingSessionDeliveries.mockClear();
    mocks.finalizeUpdateRestartSentinelRunningVersion.mockReset();
    mocks.finalizeUpdateRestartSentinelRunningVersion.mockResolvedValue(null);
    mocks.clearSentinel.mockReset();
    mocks.clearSentinel.mockResolvedValue(true);
    mocks.formatRestartSentinelMessage.mockClear();
    mocks.summarizeRestartSentinel.mockClear();
    mocks.resolveSystemMainSessionTarget.mockReset();
    mocks.resolveSystemMainSessionTarget.mockReturnValue({
      agentId: "ops",
      sessionKey: "agent:ops:main",
    });
    mocks.recordInboundSessionAndDispatchReply.mockReset();
    mocks.recordInboundSessionAndDispatchReply.mockResolvedValue(undefined);
    mocks.logInfo.mockClear();
    mocks.logWarn.mockClear();
    mocks.logError.mockClear();
  });

  it("routes post-compaction queue recovery before generic writable session loading", async () => {
    mocks.loadSessionEntry.mockImplementation(() => {
      throw new Error("generic session store must not be loaded");
    });

    await expect(
      deliverQueuedSessionDelivery({
        deps: {} as never,
        entry: {
          id: "post-compaction-disabled-before-generic-load",
          kind: "postCompactionDelegate",
          sessionKey: "agent:main:main",
          task: "remain pending while continuation is disabled",
          // Every entry this build enqueues carries its launch key (RFC §5.4.4
          // Q2); a keyless entry would end on the no-attempt-key rule instead.
          childRunId: "continuation:post-compaction-disabled-record:1",
          // Freshly armed: an entry stamped at epoch 1 would terminalize on the
          // RFC §4.4 stale gate instead of reaching the disabled deferral.
          createdAt: Date.now(),
          firstArmedAt: Date.now(),
          enqueuedAt: Date.now(),
          retryCount: 0,
        },
      }),
    ).rejects.toThrow("continuation is disabled");
    expect(mocks.loadSessionEntry).not.toHaveBeenCalled();
  });

  it("replays a bound logical recipient after a session id rollover", async () => {
    const recipientAuthority = await captureSessionRecipientAuthority({
      agentId: "main",
      env: testState.env,
      sessionKey: "agent:main:main",
    });
    mocks.isSessionRecipientAuthorityCurrent.mockReturnValue(true);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      agentId: "main",
      entry: {
        sessionId: "new-session-incarnation",
        updatedAt: 2,
      },
      store: {},
      storePath: "/tmp/sessions.json",
      canonicalKey: "agent:main:main",
      storeKeys: ["agent:main:main"],
      legacyKey: undefined,
    });

    await expect(
      deliverQueuedSessionDelivery({
        deps: {} as never,
        stateDir: testState.stateDir,
        entry: {
          id: "delivery-authority-rollover",
          kind: "systemEvent",
          sessionKey: "agent:main:main",
          text: "accepted delegate result",
          enqueuedAt: 1,
          retryCount: 0,
          recipientAuthority,
          awaitPromptAdoption: true,
        },
      }),
    ).rejects.toThrow("system event is awaiting durable prompt adoption");

    expect(mocks.enqueueSystemEvent).toHaveBeenCalledWith("accepted delegate result", {
      sessionKey: "agent:main:main",
      contextKey: "task:restart-sentinel:delivery-authority-rollover",
      sessionDeliveryAckId: "delivery-authority-rollover",
      sessionDeliveryAckStateDir: testState.stateDir,
      sessionDeliveryAwaitsTurnAdoption: true,
      recipientAuthority,
      trusted: true,
    });
    expect(mocks.requestContinuationWake).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      // The wake is agent-qualified: continuation ownership travels with the
      // wake so a replayed recipient cannot wake another agent's session.
      agentId: "main",
      reason: "restart-sentinel",
      deliveryIds: ["delivery-authority-rollover"],
    });
  });

  it.each(["owner reassignment", "member access removal", "explicit revocation"] as const)(
    "rejects a stale recipient after %s before prompt eligibility or wake",
    async (invalidation) => {
      const invalidationSlug = invalidation.replaceAll(" ", "-");
      const sessionKey = `agent:main:revoked-${invalidationSlug}`;
      const ownerA = { type: "human" as const, id: "owner-a", source: "unknown" as const };
      const authorityScope = {
        agentId: "main",
        env: testState.env,
        sessionKey,
      };
      await upsertSessionEntryCore(authorityScope, {
        sessionId: "recipient-before-revocation",
        updatedAt: 1,
        createdActor: ownerA,
      });
      const storePath = openOpenClawAgentDatabase({
        agentId: "main",
        env: testState.env,
      }).path;
      if (invalidation === "member access removal") {
        expect(
          (
            await addSessionMember(authorityScope, {
              identityId: "member-a",
              addedBy: ownerA.id,
              addedAt: 2,
            })
          ).inserted,
        ).toBe(true);
      }
      const recipientAuthority = await captureSessionRecipientAuthority(authorityScope);

      if (invalidation === "owner reassignment") {
        expect(
          assignSessionOwner(authorityScope, {
            owner: { type: "human", id: "owner-b" },
            assignedBy: ownerA,
            assignedAt: 3,
          }),
        ).not.toBeNull();
      } else if (invalidation === "member access removal") {
        expect(await removeSessionMember(authorityScope, "member-a")).not.toBeNull();
      } else {
        const deletion = await deleteSessionEntryLifecycle({
          agentId: "main",
          archiveTranscript: false,
          storePath,
          target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        });
        expect(deletion.deleted).toBe(true);
      }

      expect(
        await isActualSessionRecipientAuthorityCurrent(authorityScope, recipientAuthority),
      ).toBe(false);
      mocks.isSessionRecipientAuthorityCurrent.mockImplementation((scope, authority) =>
        isActualSessionRecipientAuthorityCurrent(scope, authority),
      );
      mocks.loadSessionEntry.mockReturnValue({
        cfg: {},
        agentId: "main",
        entry: {
          sessionId: "replacement-session",
          updatedAt: 4,
        },
        store: {},
        storePath,
        canonicalKey: sessionKey,
        storeKeys: [sessionKey],
        legacyKey: undefined,
      });

      // Refused: dead-lettered with its reason, so recovery never settles it as recovered.
      await expect(
        deliverQueuedSessionDelivery({
          deps: {} as never,
          stateDir: testState.stateDir,
          entry: {
            id: `delivery-stale-${invalidationSlug}`,
            kind: "systemEvent",
            sessionKey,
            text: "stale delegate result",
            enqueuedAt: 1,
            retryCount: 0,
            recipientAuthority,
            awaitPromptAdoption: true,
          },
        }),
      ).rejects.toMatchObject({
        name: "SessionDeliveryDeadLetteredError",
        message: "continuation return refused: recipient-authority-changed",
      });

      expect(mocks.isSessionRecipientAuthorityCurrent).toHaveBeenCalledWith(
        // The check reads under the row's owning state dir, not the process env's.
        { agentId: "main", sessionKey, storePath, env: { OPENCLAW_STATE_DIR: testState.stateDir } },
        recipientAuthority,
      );
      expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
      expect(mocks.requestContinuationWake).not.toHaveBeenCalled();
    },
  );

  it("ELLIOTT row1b witness: production notice payload must not replay after requester replacement", async () => {
    const { buildContinuationSpawnInterruptedNotice } =
      await import("../auto-reply/continuation/custody/spawn-interrupted-notice.js");
    const payload = buildContinuationSpawnInterruptedNotice({
      sessionKey: "agent:main:main",
      source: {
        kind: "record",
        recordId: "elliott-row1b",
        childRunIds: ["continuation:elliott-row1b:1"],
      },
      task: "ELLIOTT_ROW1B_TASK_CANARY",
    });
    // Real producer through serialization and real replay; not a database crash test.
    const serialized = JSON.stringify({
      ...payload,
      id: "elliott-row1b-notice",
      enqueuedAt: Date.now(),
      retryCount: 0,
    });
    const entry = JSON.parse(serialized);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      agentId: "main",
      entry: { sessionId: "replacement-r2", lifecycleRevision: "r2", updatedAt: 2 },
      store: {},
      storePath: "/tmp/sessions.json",
      canonicalKey: "agent:main:main",
      storeKeys: ["agent:main:main"],
      legacyKey: undefined,
    });
    mocks.isSessionRecipientAuthorityCurrent.mockReturnValue(false);
    await deliverQueuedSessionDelivery({
      deps: {} as never,
      stateDir: testState.stateDir,
      entry,
    }).catch(() => undefined);
    expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
    expect(mocks.requestContinuationWake).not.toHaveBeenCalled();
  });

  it("post-compaction queue-entry interrupted notice carries only the bound occurrence and replays to the unchanged requester", async () => {
    const { createContinuationRecipientAuthorityBinding } =
      await import("../auto-reply/continuation/recipient-authority-binding.js");
    const sessionKey = "agent:main:main";
    const scope = { agentId: "main", sessionKey };
    await upsertSessionEntryCore(scope, {
      sessionId: "orig-s1",
      lifecycleRevision: "orig-r1",
      updatedAt: 1,
    });
    const owner = { type: "human" as const, id: "original" };
    assignSessionOwner(scope, { owner, assignedBy: owner });
    const recipientAuthorityBinding = await createContinuationRecipientAuthorityBinding({
      requesterSessionKey: sessionKey,
    });
    const { enqueueQueueEntryInterruptedNotice } =
      await import("../auto-reply/reply/post-compaction-delegate-acceptance.js");
    const { loadPendingSessionDeliveries } =
      await import("../infra/session-delivery-queue-storage.js");
    const { captureContinuationQueueContext } =
      await import("../auto-reply/continuation/queue-context.js");
    await storeRequester({ sessionId: "orig-s1", lifecycleRevision: "orig-r1" });
    await enqueueQueueEntryInterruptedNotice({
      entry: {
        id: "pc-entry-unchanged-1",
        kind: "postCompactionDelegate",
        sessionKey,
        recipientAuthorityBinding,
        sourceSessionId: "orig-s1",
        sourceLifecycleRevision: "orig-r1",
        task: "post-compaction unchanged owner task",
        createdAt: Date.now(),
        enqueuedAt: Date.now(),
        retryCount: 0,
      },
    });
    const pending = await loadPendingSessionDeliveries(captureContinuationQueueContext());
    const noticeRow = pending.find(
      (row) =>
        row.idempotencyKey === "continuation-spawn-interrupted:queue-entry:pc-entry-unchanged-1",
    );
    expect(noticeRow).toBeDefined();
    expect(noticeRow).not.toHaveProperty("expectedRequesterOccurrence");
    expect(noticeRow).toMatchObject({
      recipientAuthority: {
        noticeOccurrence: { sessionId: "orig-s1", lifecycleRevision: "orig-r1" },
      },
    });
    mocks.enqueueSystemEvent.mockClear();
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      agentId: "main",
      entry: { sessionId: "orig-s1", lifecycleRevision: "orig-r1", updatedAt: 2 },
      store: {},
      storePath: "/tmp/sessions.json",
      canonicalKey: "agent:main:main",
      storeKeys: ["agent:main:main"],
      legacyKey: undefined,
    });
    await expect(
      deliverQueuedSessionDelivery({
        deps: {} as never,
        stateDir: testState.stateDir,
        entry: noticeRow!,
      }),
    ).rejects.toMatchObject({
      name: "SessionDeliveryDeferredError",
      awaitingAdoptionInMemory: true,
    });
    expect(mocks.enqueueSystemEvent).toHaveBeenCalledTimes(1);
  });

  type StoredRequester = {
    sessionId: string;
    lifecycleRevision?: string;
    ownerColumns?: { type: string | null; id: string | null };
  };

  function setRequesterOwnerColumns(ownerColumns: {
    type: string | null;
    id: string | null;
  }): void {
    const { changes } = openOpenClawAgentDatabase({ agentId: "main", env: testState.env })
      .db.prepare(
        "UPDATE session_nodes SET owner_actor_type = ?, owner_actor_id = ? WHERE session_key = ?",
      )
      .run(ownerColumns.type, ownerColumns.id, "agent:main:main");
    expect(Number(changes)).toBe(1);
  }

  // The notice check reads the owner columns itself, so these cases need a stored row.
  async function storeRequester({ ownerColumns, ...current }: StoredRequester): Promise<void> {
    const sessionKey = "agent:main:main";
    const scope = { agentId: "main", env: testState.env, sessionKey };
    await upsertSessionEntryCore(scope, { ...current, updatedAt: 2 });
    // The notice reads the requester through the real store of its own agent.
    mocks.resolveSessionAgentId.mockReturnValue("main");
    const database = openOpenClawAgentDatabase({ agentId: "main", env: testState.env });
    if (ownerColumns) {
      setRequesterOwnerColumns(ownerColumns);
    }
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      agentId: "main",
      entry: loadSessionEntry(scope),
      store: {},
      storePath: database.path,
      canonicalKey: sessionKey,
      storeKeys: [sessionKey],
      legacyKey: undefined,
    });
  }

  const undecodableOwners = [
    { label: "a type but no id", ownerColumns: { type: "human", id: null } },
    { label: "an id but no type", ownerColumns: { type: null, id: "alice" } },
    { label: "an unknown type", ownerColumns: { type: "martian", id: "alice" } },
    { label: "a blank id", ownerColumns: { type: "human", id: " " } },
  ];

  it.each<{
    name: string;
    expected: { sessionId: string; lifecycleRevision?: string; ownerAbsent: true };
    current: StoredRequester;
    delivered: number;
  }>([
    {
      name: "delivers once to the unchanged ownerless requester",
      expected: { sessionId: "ownerless-s1", ownerAbsent: true },
      current: { sessionId: "ownerless-s1" },
      delivered: 1,
    },
    {
      name: "delivers once to the unchanged ownerless requester with a revision",
      expected: { sessionId: "ownerless-s1", lifecycleRevision: "r1", ownerAbsent: true },
      current: { sessionId: "ownerless-s1", lifecycleRevision: "r1" },
      delivered: 1,
    },
    {
      name: "refuses an ownerless requester replaced after the notice was written",
      expected: { sessionId: "ownerless-s1", ownerAbsent: true },
      current: { sessionId: "ownerless-s2" },
      delivered: 0,
    },
    {
      name: "refuses an ownerless requester that gained an owner",
      expected: { sessionId: "ownerless-s1", ownerAbsent: true },
      current: {
        sessionId: "ownerless-s1",
        ownerColumns: { type: "human", id: "alice" },
      },
      delivered: 0,
    },
    {
      name: "refuses an ownerless requester that gained a revision",
      expected: { sessionId: "ownerless-s1", ownerAbsent: true },
      current: { sessionId: "ownerless-s1", lifecycleRevision: "r2" },
      delivered: 0,
    },
    ...undecodableOwners.flatMap(({ label, ownerColumns }) =>
      [undefined, "r1"].map((lifecycleRevision) => {
        const current = {
          sessionId: "ownerless-s1",
          ...(lifecycleRevision ? { lifecycleRevision } : {}),
        };
        return {
          name: `refuses a requester whose owner now has ${label}${lifecycleRevision ? ", with a revision" : ""}`,
          expected: { ...current, ownerAbsent: true as const },
          current: { ...current, ownerColumns },
          delivered: 0,
        };
      }),
    ),
  ])("interrupted spawn notice $name", async ({ expected, current, delivered }) => {
    const { buildContinuationSpawnInterruptedNotice } =
      await import("../auto-reply/continuation/custody/spawn-interrupted-notice.js");
    const payload = buildContinuationSpawnInterruptedNotice({
      sessionKey: "agent:main:main",
      source: {
        kind: "record",
        recordId: "ownerless-record",
        childRunIds: ["continuation:ownerless-record:1"],
      },
      task: "ownerless delegate task",
      expectedRequesterOccurrence: expected,
    });
    const storedEntry = JSON.stringify({
      ...payload,
      id: "ownerless-record-notice",
      enqueuedAt: Date.now(),
      retryCount: 0,
    });
    const entry = JSON.parse(storedEntry);
    await storeRequester(current);
    await deliverQueuedSessionDelivery({
      deps: {} as never,
      stateDir: testState.stateDir,
      entry,
    }).catch(() => undefined);
    expect(mocks.enqueueSystemEvent).toHaveBeenCalledTimes(delivered);
  });

  // A PostgreSQL Gateway refuses session store reads on its main thread.
  it("reads the ownerless requester of an interrupted spawn notice in the session worker", async () => {
    const { buildContinuationSpawnInterruptedNotice } =
      await import("../auto-reply/continuation/custody/spawn-interrupted-notice.js");
    const payload = buildContinuationSpawnInterruptedNotice({
      sessionKey: "agent:main:main",
      source: {
        kind: "record",
        recordId: "worker-read-record",
        childRunIds: ["continuation:worker-read-record:1"],
      },
      task: "ownerless delegate task",
      expectedRequesterOccurrence: { sessionId: "ownerless-s1", ownerAbsent: true },
    });
    await storeRequester({ sessionId: "ownerless-s1" });
    mainThreadOwnerRead.calls = 0;
    mainThreadOwnerRead.refuse = true;
    try {
      await deliverQueuedSessionDelivery({
        deps: {} as never,
        stateDir: testState.stateDir,
        entry: {
          ...payload,
          id: "worker-read-notice",
          enqueuedAt: Date.now(),
          retryCount: 0,
        },
      }).catch(() => undefined);
    } finally {
      mainThreadOwnerRead.refuse = false;
    }
    expect(mainThreadOwnerRead.calls).toBe(0);
    expect(mocks.enqueueSystemEvent).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "delivers to the unchanged ownerless source", ownerColumns: undefined, delivered: 1 },
    {
      name: "refuses an ownerless source that gained an owner",
      ownerColumns: { type: "human", id: "alice" },
      delivered: 0,
    },
    ...undecodableOwners.map(({ label, ownerColumns }) => ({
      name: `refuses a source whose owner now has ${label}`,
      ownerColumns,
      delivered: 0,
    })),
  ])(
    "post-compaction queue-entry interrupted notice $name",
    async ({ ownerColumns, delivered }) => {
      const { enqueueQueueEntryInterruptedNotice } =
        await import("../auto-reply/reply/post-compaction-delegate-acceptance.js");
      const { loadPendingSessionDeliveries } =
        await import("../infra/session-delivery-queue-storage.js");
      const { captureContinuationQueueContext } =
        await import("../auto-reply/continuation/queue-context.js");
      await storeRequester({ sessionId: "ownerless-s1" });
      await enqueueQueueEntryInterruptedNotice({
        entry: {
          id: "pc-entry-ownerless",
          kind: "postCompactionDelegate",
          sessionKey: "agent:main:main",
          sourceSessionId: "ownerless-s1",
          sourceOwnerAbsent: true,
          task: "post-compaction ownerless task",
          createdAt: Date.now(),
          enqueuedAt: Date.now(),
          retryCount: 0,
        },
      });
      const pending = await loadPendingSessionDeliveries(captureContinuationQueueContext());
      const noticeRow = pending.find(
        (row) =>
          row.idempotencyKey === "continuation-spawn-interrupted:queue-entry:pc-entry-ownerless",
      );
      expect(noticeRow).toBeDefined();
      expect(mocks.enqueueSystemEvent).toHaveBeenCalledTimes(1);
      mocks.enqueueSystemEvent.mockClear();
      await storeRequester({ sessionId: "ownerless-s1", ownerColumns });
      await deliverQueuedSessionDelivery({
        deps: {} as never,
        stateDir: testState.stateDir,
        entry: noticeRow!,
      }).catch(() => undefined);
      expect(mocks.enqueueSystemEvent).toHaveBeenCalledTimes(delivered);
    },
  );

  const startOwnerlessNotice = async () => {
    const { enqueueQueueEntryInterruptedNotice } =
      await import("../auto-reply/reply/post-compaction-delegate-acceptance.js");
    return () =>
      enqueueQueueEntryInterruptedNotice({
        entry: {
          id: "pc-entry-race",
          kind: "postCompactionDelegate",
          sessionKey: "agent:main:main",
          sourceSessionId: "ownerless-s1",
          sourceOwnerAbsent: true,
          task: "post-compaction ownerless race task",
          createdAt: Date.now(),
          enqueuedAt: Date.now(),
          retryCount: 0,
        },
      });
  };
  const loadRaceNoticeRow = async () => {
    const { loadPendingSessionDeliveries } =
      await import("../infra/session-delivery-queue-storage.js");
    const { captureContinuationQueueContext } =
      await import("../auto-reply/continuation/queue-context.js");
    const pending = await loadPendingSessionDeliveries(captureContinuationQueueContext());
    return pending.find(
      (row) => row.idempotencyKey === "continuation-spawn-interrupted:queue-entry:pc-entry-race",
    );
  };
  const changedRequesters: { change: string; current: StoredRequester }[] = [
    { change: "was replaced", current: { sessionId: "ownerless-s2" } },
    {
      change: "gained a revision",
      current: { sessionId: "ownerless-s1", lifecycleRevision: "r2" },
    },
    {
      change: "gained an owner",
      current: { sessionId: "ownerless-s1", ownerColumns: { type: "human", id: "alice" } },
    },
    ...undecodableOwners.map(({ label, ownerColumns }) => ({
      change: `has an owner with ${label}`,
      current: { sessionId: "ownerless-s1", ownerColumns },
    })),
  ];

  it.each([{ change: "is missing", current: undefined }, ...changedRequesters])(
    "queue-entry notice is neither queued nor surfaced when the requester $change before the enqueue",
    async ({ current }) => {
      const enqueueNotice = await startOwnerlessNotice();
      if (current) {
        await storeRequester(current);
      }
      await enqueueNotice();
      expect(await loadRaceNoticeRow()).toBeUndefined();
      expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
      expect(mocks.requestContinuationWake).not.toHaveBeenCalled();
    },
  );

  it("queue-entry notice stays owed while its requester is unreadable and goes out once it reads", async () => {
    const enqueueNotice = await startOwnerlessNotice();
    await storeRequester({ sessionId: "ownerless-s1" });
    mainThreadOwnerRead.refuse = true;
    workerOwnerRead.refuse = true;
    try {
      await expect(enqueueNotice()).rejects.toMatchObject({
        name: "SessionDeliveryDeferredError",
      });
      expect(await loadRaceNoticeRow()).toBeUndefined();
      expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
      workerOwnerRead.refuse = false;
      await enqueueNotice();
    } finally {
      mainThreadOwnerRead.refuse = false;
      workerOwnerRead.refuse = false;
    }
    expect(await loadRaceNoticeRow()).toBeDefined();
    expect(mocks.enqueueSystemEvent).toHaveBeenCalledTimes(1);
  });

  it("reads an ownerless requester from the notice queue's own state directory", async () => {
    const { buildContinuationSpawnInterruptedNotice } =
      await import("../auto-reply/continuation/custody/spawn-interrupted-notice.js");
    const payload = buildContinuationSpawnInterruptedNotice({
      sessionKey: "agent:main:main",
      source: {
        kind: "record",
        recordId: "queue-state-record",
        childRunIds: ["continuation:queue-state-record:1"],
      },
      task: "ownerless delegate task",
      expectedRequesterOccurrence: { sessionId: "ownerless-s1", ownerAbsent: true },
    });
    const storedEntry = JSON.stringify({
      ...payload,
      id: "queue-state-notice",
      enqueuedAt: Date.now(),
      retryCount: 0,
    });
    await storeRequester({ sessionId: "ownerless-s1" });
    workerOwnerRead.stateDir = undefined;
    vi.stubEnv("OPENCLAW_STATE_DIR", `${testState.stateDir}-ambient`);
    try {
      await deliverQueuedSessionDelivery({
        deps: {} as never,
        stateDir: testState.stateDir,
        entry: JSON.parse(storedEntry),
      }).catch(() => undefined);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(workerOwnerRead.stateDir).toBe(testState.stateDir);
  });

  const ownerColumnNames = [
    "owner_actor_type",
    "owner_actor_id",
    "owner_assigned_by_type",
    "owner_assigned_by_id",
    "owner_assigned_at",
  ];
  it.each([
    { schema: "every owner column and no owner", owner: undefined, dropped: [], ownerAbsent: true },
    {
      schema: "no owner columns at all",
      owner: undefined,
      dropped: ownerColumnNames,
      ownerAbsent: true,
    },
    {
      schema: "an owner but an incomplete column group",
      owner: { type: "human", id: "alice" },
      dropped: ["owner_assigned_at"],
      ownerAbsent: false,
    },
    {
      schema: "no owner values and an incomplete column group",
      owner: undefined,
      dropped: ["owner_assigned_at"],
      ownerAbsent: false,
    },
  ])("the worker read reports ownerAbsent=$ownerAbsent for $schema", async (row) => {
    const { readSessionEntryWithOwnerAbsenceInWorker } =
      await import("../config/sessions/session-entry-read-runtime.js");
    await storeRequester({ sessionId: "ownerless-s1", ownerColumns: row.owner });
    const { db } = openOpenClawAgentDatabase({ agentId: "main", env: testState.env });
    for (const column of row.dropped) {
      db.exec(`ALTER TABLE session_nodes DROP COLUMN ${column}`);
    }
    const read = await readSessionEntryWithOwnerAbsenceInWorker(
      { sessionKey: "agent:main:main", agentId: "main", readConsistency: "latest" },
      () => {},
    );
    expect(read).toMatchObject({
      entry: { sessionId: "ownerless-s1" },
      ownerAbsent: row.ownerAbsent,
    });
  });

  it.each([
    { label: "a decodable identity", ownerColumns: { type: "human", id: "alice" } },
    ...undecodableOwners,
  ])(
    "queue-entry notice is queued but not surfaced when an owner with $label appears between the check and the commit",
    async ({ ownerColumns }) => {
      const enqueueNotice = await startOwnerlessNotice();
      await storeRequester({ sessionId: "ownerless-s1" });
      const storage = await import("../infra/session-delivery-queue-storage.js");
      const enqueueWithStatus = storage.enqueueSessionDeliveryWithStatus;
      const enqueueSpy = vi
        .spyOn(storage, "enqueueSessionDeliveryWithStatus")
        .mockImplementationOnce(async (...args) => {
          setRequesterOwnerColumns(ownerColumns);
          return await enqueueWithStatus(...args);
        });
      try {
        await enqueueNotice();
        expect(enqueueSpy).toHaveBeenCalledTimes(1);
      } finally {
        enqueueSpy.mockRestore();
      }
      // The row keeps the captured occurrence, so its own delivery holds it too.
      const noticeRow = await loadRaceNoticeRow();
      expect(noticeRow).toBeDefined();
      await deliverQueuedSessionDelivery({
        deps: {} as never,
        stateDir: testState.stateDir,
        entry: noticeRow!,
      }).catch(() => undefined);
      expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
      expect(mocks.requestContinuationWake).not.toHaveBeenCalled();
    },
  );

  it.each(changedRequesters)(
    "queue-entry notice stays queued but is not surfaced when the requester $change after the commit",
    async ({ current }) => {
      const enqueueNotice = await startOwnerlessNotice();
      await storeRequester({ sessionId: "ownerless-s1" });
      const storage = await import("../infra/session-delivery-queue-storage.js");
      const enqueueWithStatus = storage.enqueueSessionDeliveryWithStatus;
      const enqueueSpy = vi
        .spyOn(storage, "enqueueSessionDeliveryWithStatus")
        .mockImplementationOnce(async (...args) => {
          const result = await enqueueWithStatus(...args);
          await storeRequester(current);
          return result;
        });
      try {
        await enqueueNotice();
        expect(enqueueSpy).toHaveBeenCalledTimes(1);
      } finally {
        enqueueSpy.mockRestore();
      }
      const noticeRow = await loadRaceNoticeRow();
      expect(noticeRow).toBeDefined();
      expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
      expect(mocks.requestContinuationWake).not.toHaveBeenCalled();
      await deliverQueuedSessionDelivery({
        deps: {} as never,
        stateDir: testState.stateDir,
        entry: noticeRow!,
      }).catch(() => undefined);
      expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
    },
  );

  it("preserves distinct durable identities for identical recovered system events", async () => {
    const createEntry = (id: string) =>
      ({
        id,
        kind: "systemEvent",
        sessionKey: "agent:main:main",
        text: "continue after restart",
        // Real continuation returns are written awaiting prompt adoption (targeting.ts);
        // upstream #185730 leaves plain legacy system-event rows inert.
        awaitPromptAdoption: true,
        enqueuedAt: 1,
        retryCount: 0,
      }) as const;

    // Each row is queued as a system event, then deferred until its prompt adopts it.
    for (const id of ["session-delivery-a", "session-delivery-b"]) {
      await expect(
        deliverQueuedSessionDelivery({
          deps: {} as never,
          entry: createEntry(id),
          stateDir: "/tmp/restart-delivery-state",
        }),
      ).rejects.toMatchObject({
        name: "SessionDeliveryDeferredError",
        awaitingAdoptionInMemory: true,
      });
    }

    // Each durable row keeps its own occurrence identity in the queued event.
    expect(mocks.enqueueSystemEvent).toHaveBeenNthCalledWith(
      1,
      "continue after restart",
      expect.objectContaining({
        sessionKey: "agent:main:main",
        contextKey: "task:restart-sentinel:session-delivery-a",
      }),
    );
    expect(mocks.enqueueSystemEvent).toHaveBeenNthCalledWith(
      2,
      "continue after restart",
      expect.objectContaining({
        sessionKey: "agent:main:main",
        contextKey: "task:restart-sentinel:session-delivery-b",
      }),
    );
  });

  it("replays a main-child continuation return only for its helper recipient", async () => {
    const sessionKey = "agent:helper:return";
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      agentId: "helper",
      entry: undefined,
      store: {},
      storePath: "/tmp/helper-sessions.json",
      canonicalKey: sessionKey,
      storeKeys: [sessionKey],
      legacyKey: undefined,
    });

    // A continuation return settles only on prompt adoption, including a row
    // written before returns carried awaitPromptAdoption: replay keeps it pending.
    await expect(
      deliverQueuedSessionDelivery({
        deps: {} as never,
        entry: {
          id: "continuation-return-helper-replay",
          kind: "systemEvent",
          sessionKey,
          agentId: "helper",
          text: "main child completed",
          idempotencyKey: "continuation-return:main-child:agent:helper:return",
          enqueuedAt: 1,
          retryCount: 0,
        },
        stateDir: "/tmp/restart-delivery-state",
      }),
    ).rejects.toThrow("system event is awaiting durable prompt adoption");

    const eventOptions = mocks.enqueueSystemEvent.mock.calls[0]?.[1];
    const helperQueueKey = resolveSystemEventQueueKey(sessionKey, "helper");
    expect(eventOptions).toMatchObject({ sessionKey: helperQueueKey });
    // Ownership is the agent-qualified queue key: main cannot derive a queue for this replay.
    expect(() => resolveSystemEventQueueKey(helperQueueKey, "main")).toThrow(
      "System event owner does not match its session key.",
    );
    expect(mocks.requestContinuationWake).toHaveBeenCalledWith({
      sessionKey,
      agentId: "helper",
      reason: "restart-sentinel",
      deliveryIds: ["continuation-return-helper-replay"],
    });
  });

  it.each([
    { name: "missing", agentId: undefined },
    { name: "mismatched", agentId: "main" },
  ])("fails closed when a continuation return recipient owner is $name", async ({ agentId }) => {
    await expect(
      deliverQueuedSessionDelivery({
        deps: {} as never,
        entry: {
          id: `continuation-return-helper-${agentId ?? "missing"}`,
          kind: "systemEvent",
          sessionKey: "agent:helper:return",
          ...(agentId ? { agentId } : {}),
          text: "must not replay",
          idempotencyKey: `continuation-return:invalid-${agentId ?? "missing"}`,
          enqueuedAt: 1,
          retryCount: 0,
        },
      }),
    ).rejects.toThrow(/recipient owner (is unavailable|mismatches)/);
    expect(mocks.enqueueSystemEvent).not.toHaveBeenCalled();
    expect(mocks.requestContinuationWake).not.toHaveBeenCalled();
  });
});
