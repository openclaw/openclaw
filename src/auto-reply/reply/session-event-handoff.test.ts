import "../../test-utils/prepare-compiled-subprocesses.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it as baseIt, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
  withinTest,
} from "../../../test/helpers/promise.js";
import {
  assertOperatorAccessProgramAllowed,
  createOperationalRunInstanceRef,
} from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { withAgentDeletion } from "../../agents/agent-lifecycle-registry.js";
import { captureRequesterOrigin, type RequesterOrigin } from "../../agents/requester-origin.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  createCausedAbortError,
} from "../../agents/run-termination.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import * as loadedChannels from "../../channels/plugins/registry-loaded.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import {
  commitReplySessionInitialization,
  loadReplySessionInitializationSnapshot,
} from "../../config/sessions/session-accessor.reset.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import * as sessionReplacement from "../../config/sessions/session-accessor.sqlite-replacement-worker.js";
import * as sessionEntryRead from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunContext,
} from "../../infra/agent-run-registry.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import {
  registerSessionBindingAdapter,
  unregisterSessionBindingAdapter,
  type SessionBindingRecord,
} from "../../infra/outbound/session-binding-service.js";
import {
  enqueueRequiredSystemEventEntry,
  isSystemEventTurnOwned,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import * as gatewayWork from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { owe, readPendingOwed } from "../../sessions/owed.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { persistUserTurnTranscript } from "../../sessions/user-turn-transcript.persistence.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { GetReplyOptions, QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import {
  captureExecExitDelivery,
  checkExecReportRoute,
  resolveExecExitDelivery,
} from "./exec-exit-delivery.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { buildSessionEventContext } from "./session-event-context.js";
import type { SessionEventOptions } from "./session-event-contract.js";
import {
  assertSessionEventTargetCurrent as assertTargetCurrent,
  combineSessionEventTargetsForHost,
  captureSessionEventTargetForHost as captureTarget,
  enqueueSessionEventForHost as enqueueEvent,
} from "./session-event-handoff.js";
import {
  prepareSessionEventTargetForHost as prepareTarget,
  readSessionEventTargetRequesterOrigin,
  readSessionEventTargetRequesterSteerEligible,
  readSessionEventTargetTurnSender,
} from "./session-event-target.js";
import { drainFormattedSystemEvents } from "./session-system-events.js";
import {
  adoptSteeredReplyCompletion,
  bindSteeredReplyCompletion,
  recordSteeredReplyCompletion,
} from "./steered-reply-completion.js";
const dispatch = vi.hoisted(() =>
  vi.fn<typeof import("../dispatch.js").dispatchInboundMessageWithRoutedChannelDispatcher>(() => {
    throw new Error("Unexpected reply dispatch for a retired event target");
  }),
);
// mock-isolation: Reject unexpected reply execution; retired-target cases stop before admission.
vi.mock("../dispatch.js", () => ({
  dispatchInboundMessageWithRoutedChannelDispatcher: dispatch,
}));

const continuation = vi.spyOn(gatewayWork, "runWithGatewayDetachedWorkContinuation");
const sessionKey = "agent:main:event-origin";
const eventScope = { agentId: "main", sessionKey };
const route = {
  channel: "telegram",
  to: "-100001",
  accountId: "event-account",
  threadId: "42",
};

function joinContinuations() {
  return Promise.allSettled(
    continuation.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
  );
}

type ReadOwner = sessionEntryRead.SessionEntryReadWorkerOwner;
function interceptReadOwner(intercept: (owner: ReadOwner) => ReadOwner | Promise<ReadOwner>) {
  const original = sessionEntryRead.withSessionEntryReadOnlyInWorker;
  return vi
    .spyOn(sessionEntryRead, "withSessionEntryReadOnlyInWorker")
    .mockImplementation((input, assertCurrent, consume, prepare) =>
      original(
        input,
        assertCurrent,
        (read, owner) => {
          const next = intercept(owner);
          return next instanceof Promise
            ? next.then((value) => consume(read, value))
            : consume(read, next);
        },
        prepare,
      ),
    );
}

async function expectStopped(
  receipt: ReturnType<typeof enqueueEvent>,
  status: "failed" | "cancelled",
  error?: string,
) {
  await expect(receipt.settled).resolves.toMatchObject({
    status,
    executionStarted: false,
    delivered: false,
    ...(error ? { error: expect.stringContaining(error) } : {}),
  });
}

function enqueueCompletion(
  expectedTarget: Parameters<typeof enqueueEvent>[1]["expectedTarget"],
  options: Omit<
    Parameters<typeof enqueueEvent>[1],
    "agentId" | "sessionKey" | "source" | "expectedTarget"
  > = {},
) {
  return enqueueEvent("Process completed", {
    ...eventScope,
    source: "exec",
    expectedTarget,
    ...options,
  });
}

async function withTargetFixture(
  run: (fixture: OpenClawTestState & { storePath: string }) => Promise<void>,
  options: { empty?: boolean; native?: boolean; allowDispatch?: boolean } = {},
) {
  await withOpenClawTestState(
    {
      label: "session-event-target",
      ...(options.native ? { env: { OPENCLAW_TEST_FAST: "0" } } : {}),
    },
    async (state) => {
      setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
      openOpenClawStateDatabase({ env: state.env });
      if (!options.empty) {
        const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
        writeSessionEntry(database, sessionKey, {
          sessionId: "original-session",
          lifecycleRevision: "original-revision",
          updatedAt: 1,
          delivery: normalizeSessionDeliveryState({ context: route }),
          permissionMode: "full",
        });
      }
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main", env: state.env });
      try {
        await run({ ...state, storePath });
        if (!options.allowDispatch) {
          expect(dispatch).not.toHaveBeenCalled();
        }
      } finally {
        resetSystemEventsForTest();
        gatewayWork.resetGatewayWorkAdmission();
        await joinContinuations();
        expect(gatewayWork.getActiveGatewayRootWorkCount()).toBe(0);
      }
    },
  );
}

type TargetFixture = OpenClawTestState & { storePath: string };
const it = baseIt.extend<{
  state: TargetFixture;
  nativeState: TargetFixture;
  receiptState: TargetFixture;
  coldState: TargetFixture;
  emptyState: TargetFixture;
}>({
  state: async ({ task: _task }, use) => withTargetFixture(use),
  nativeState: async ({ task: _task }, use) => withTargetFixture(use, { native: true }),
  receiptState: async ({ task: _task }, use) =>
    withTargetFixture(use, { native: true, allowDispatch: true }),
  coldState: async ({ task: _task }, use) => withTargetFixture(use, { empty: true, native: true }),
  emptyState: async ({ task: _task }, use) => withTargetFixture(use, { empty: true }),
});

beforeEach(() => {
  continuation.mockClear();
  dispatch.mockClear();
  resetSystemEventsForTest();
  gatewayWork.resetGatewayWorkAdmission();
});

afterAll(() => {
  continuation.mockRestore();
});

describe("session event target custody", () => {
  it.for([
    "queued",
    "queued-stop",
    "direct",
    "direct-mixed-write",
    "direct-earlier-send",
    "queued-earlier-send",
    "queued-write",
    "direct-preparation",
    "queued-preparation",
  ] as const)(
    "retains a steered task failure through the %s event boundary",
    async (mode, { receiptState: { env }, signal }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const cause = new Error("task delivery failed after model completion");
      const preparation = mode.endsWith("-preparation");
      const mixedWrite = mode === "direct-mixed-write";
      const earlierSend = mode.endsWith("-earlier-send");
      using earlierRoute = earlierSend
        ? vi.spyOn(await import("./route-reply.js"), "routePreparedReply").mockResolvedValue({
            ok: false,
            delivered: false,
            error: cause.message,
          })
        : undefined;
      const queued = mode === "queued" || mode === "queued-stop";
      const stopped = mode === "queued-stop";
      using transform = preparation
        ? vi.spyOn(loadedChannels, "getLoadedChannelPluginForRead").mockReturnValue({
            ...createChannelTestPluginBase({ id: "telegram" }),
            messaging: {
              transformReplyPayload: ({ payload }) => {
                if (payload.text === "failed answer") {
                  throw cause;
                }
                return payload;
              },
            },
          })
        : undefined;
      void transform;
      const siblingStarted = createDeferred();
      const siblingRelease = createDeferred();
      let hookSettled = false;
      const deliver = Object.assign(
        vi.fn(
          async (
            _batch: QueuedFollowupReplyBatch,
            reportDelivery?: (receipt: { visibleReplySent: boolean }) => void,
          ) => {
            if (mixedWrite || earlierSend) {
              if (earlierSend) {
                siblingStarted.resolve();
                await siblingRelease.promise;
              }
              reportDelivery?.({ visibleReplySent: true });
            } else if (preparation) {
              siblingStarted.resolve();
              await siblingRelease.promise;
            } else if (!queued) {
              throw cause;
            }
          },
        ),
        { ownsCompletion: (channel: string | undefined) => channel === route.channel },
      );
      dispatch.mockImplementationOnce(async ({ replyOptions, dispatcherOptions }) => {
        const operation = createReplyOperation({
          sessionKey,
          sessionId: target.sessionId,
          resetTriggered: false,
        });
        try {
          replyOptions!.onReplyOperationOwned?.(operation);
          replyOptions!.onReplyOperationAdmitted?.(operation);
          const execution = replyOptions!.internalEventExecution!;
          const incoming = createQueueTestRun(
            {
              prompt: "joined request",
              messageId: "joined-message",
              originatingChannel: route.channel,
              originatingTo: route.to,
              originatingAccountId: route.accountId,
              originatingThreadId: route.threadId,
              queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver },
            },
            { ...eventScope, sessionId: target.sessionId },
          );
          bindSteeredReplyCompletion(
            operation,
            "event-run",
            {
              ...incoming,
              run: { ...incoming.run, internalEventExecution: execution },
            },
            () => {},
          );
          adoptSteeredReplyCompletion(operation, incoming, {
            Provider: route.channel,
            From: route.to,
          });
          if (!queued && !preparation && !earlierSend) {
            const sibling = {
              ...incoming,
              queuedFollowupReplyDisposition: {
                kind: "deliver" as const,
                sendPolicy: "allow" as const,
                deliver: Object.assign(
                  async () => {
                    siblingStarted.resolve();
                    await siblingRelease.promise;
                    if (mixedWrite) {
                      throw cause;
                    }
                  },
                  { ownsCompletion: deliver.ownsCompletion },
                ),
              },
            };
            adoptSteeredReplyCompletion(operation, sibling, {
              Provider: route.channel,
              From: route.to,
            });
          }
          recordSteeredReplyCompletion(operation, { kind: "completed" });
          execution.onStarted("event-run");
          if (mode === "direct-preparation") {
            await execution.onDeliverySubmitted!();
            expect(deliver).not.toHaveBeenCalled();
          }
          if (queued) {
            if (stopped) {
              operation.abort(createAgentRunDirectAbortError("user-stop"));
              expect(operation.result).toMatchObject({ kind: "aborted", code: "aborted_by_user" });
            }
            execution.onFailed?.(cause);
            await replyOptions!.onQueuedFollowupReplyBatch!({
              kind: "queued-followup",
              runId: "event-run",
              originatingChannel: route.channel,
              payloads: [],
              completion: { kind: "failed", error: cause.message },
            });
          } else {
            const payloads = preparation
              ? [{ text: "retained answer" }, { text: "failed answer" }]
              : earlierSend
                ? [
                    setReplyPayloadMetadata(
                      { text: "earlier answer" },
                      { precedingInputAnswer: true },
                    ),
                    { text: "accepted answer" },
                  ]
                : mixedWrite
                  ? [{ text: "accepted answer" }]
                  : [];
            const direct =
              mode === "direct-preparation" || mixedWrite || mode === "direct-earlier-send"
                ? createReplyDispatcher(dispatcherOptions)
                : undefined;
            if (direct) {
              for (const payload of payloads) {
                direct.sendFinalReply(payload);
              }
              direct.markComplete();
              await direct.waitForDelivery?.();
            }
            const finished = mode.startsWith("direct")
              ? execution.onDelivered!()
              : replyOptions!.onQueuedFollowupReplyBatch!({
                  kind: "queued-followup",
                  runId: "event-run",
                  originatingChannel: route.channel,
                  payloads,
                  completion: { kind: "completed" },
                });
            const observed = Promise.resolve(finished).finally(() => {
              hookSettled = true;
            });
            if (mode === "direct-preparation" || earlierSend) {
              await observed;
            } else {
              await expect(observed).rejects.toBe(cause);
            }
            if (mode === "queued-preparation") {
              operation.fail("run_failed", cause);
            }
            const receipt = await direct?.waitForIdle();
            if (earlierSend && direct) {
              expect(receipt).toMatchObject({
                counts: { final: { delivered: 1, failedAfterSend: 1 } },
              });
            }
          }
          return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
        } finally {
          operation.complete();
        }
      });
      const settled = enqueueCompletion(target).settled;
      try {
        if (!queued) {
          await withinTest(siblingStarted.promise, signal);
          await nextEventLoopTurn();
          expect(hookSettled).toBe(false);
        }
      } finally {
        siblingRelease.resolve();
        await withinTest(settled, signal);
      }
      const outcome = await settled;
      expect(outcome.executionStarted).toBe(true);
      if (!stopped) {
        expect(outcome).toMatchObject({
          status: "failed",
          error: expect.stringContaining(cause.message),
        });
      }
      if (earlierSend) {
        expect(earlierRoute).toHaveBeenCalledTimes(1);
        expect(outcome.deliveryError).toBe(cause.message);
      }
      if (mixedWrite || earlierSend) {
        expect(outcome).toMatchObject({ answered: true, delivered: true });
        expect(deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            completion: { kind: "completed" },
            payloads: [expect.objectContaining({ text: "accepted answer" })],
          }),
          expect.any(Function),
        );
      }
      if (queued || preparation) {
        expect(deliver).toHaveBeenCalledTimes(1);
        expect(deliver.mock.calls[0]?.[0]).toMatchObject({
          completion: stopped ? { kind: "aborted" } : { kind: "failed", error: cause.message },
          payloads: [],
        });
      }
    },
  );
  it.for(["busy", "aborted"] as const)(
    "reports a final dispatch refusal before event execution (%s)",
    async (refusal, { receiptState: { env } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const dispatchResult = {
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
        sessionEventFinalDispatchRefusal: refusal,
      };
      dispatch.mockResolvedValueOnce(dispatchResult);
      const receipt = enqueueCompletion(target);
      await expectStopped(receipt, "failed", `Final reply dispatch was ${refusal}`);
    },
  );

  it("refuses a pending stable occurrence without acknowledging committed input", async ({
    nativeState: { env },
  }) => {
    const target = await captureTarget("main", sessionKey, { env });
    const options = {
      ...eventScope,
      source: "plugin" as const,
      sourceTurnId: "pending-plugin-input",
      expectedTarget: target,
    };
    const first = enqueueEvent("Pending notice", options);
    try {
      expect(() => enqueueEvent("Pending notice", options)).toThrow("already pending");
    } finally {
      first.cancel();
      expect((await first.settled).previouslyCommitted).toBeUndefined();
    }
  });

  it.for(["committed", "unrelated", "replaced", "readmission"] as const)(
    "acknowledges only committed plugin input in the admitted transcript (%s)",
    async (kind, { receiptState: { env, storePath } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const sourceTurnId = "plugin-event:committed-fixture";
      await persistUserTurnTranscript({
        ...eventScope,
        storePath,
        sessionId: target.sessionId,
        sessionEntry: undefined,
        input: {
          text: "Committed notice",
          idempotencyKey: sourceTurnId,
          provenance:
            kind === "unrelated"
              ? { kind: "external_user" }
              : { kind: "internal_system", sourceTool: "plugin" },
        },
      });
      if (kind === "replaced") {
        await replaceSessionEntry(
          { ...eventScope, storePath },
          { sessionId: "replacement", lifecycleRevision: "new", updatedAt: Date.now() },
        );
      }
      const forwards = kind === "replaced" || kind === "readmission";
      if (forwards) {
        dispatch.mockImplementationOnce(() => {
          throw new Error("stop at retained admission");
        });
      }
      const occurrence =
        kind === "readmission"
          ? enqueueRequiredSystemEventEntry(
              "Committed notice",
              { sessionKey, sessionStorePath: storePath },
              { occurrenceId: sourceTurnId },
            )
          : undefined;
      if (kind === "readmission") {
        expect(occurrence).not.toBeNull();
      }
      const receipt = enqueueEvent("Committed notice", {
        ...eventScope,
        source: "plugin",
        sourceTurnId,
        expectedTarget: target,
        ...(occurrence ? { occurrences: [occurrence] } : {}),
      });
      if (kind === "committed") {
        expect(await receipt.accepted).toEqual({ ok: true });
        receipt.cancel();
        expect(await receipt.settled).toMatchObject({
          status: "completed",
          previouslyCommitted: true,
          executionStarted: false,
          delivered: false,
        });
        expect(peekSystemEventEntries(sessionKey)).toHaveLength(0);
        expect(dispatch).not.toHaveBeenCalled();
        return;
      }
      const outcome = await receipt.settled;
      expect(outcome.status).not.toBe("completed");
      expect(outcome.previouslyCommitted).toBeUndefined();
      if (forwards) {
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            replyOptions: expect.objectContaining({
              expectedExistingSessionId: kind === "replaced" ? "replacement" : "original-session",
            }),
          }),
        );
      } else {
        expect(dispatch).not.toHaveBeenCalled();
      }
    },
  );

  it("retains scheduled sandbox restrictions for every target and private skill pins only for absent ones", async ({
    state: _state,
  }) => {
    const profile = ensureProfileForEmail("scheduled-creator@example.test");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const guest = {
      agents: ["main"],
      sessions: { others: "none" as const },
      scopes: ["operator.read" as const],
      sandbox: "required" as const,
    };
    const cfg: OpenClawConfig = {
      gateway: { roles: { default: "guest", definitions: { guest } } },
    };
    const actor = { type: "human", source: "profile", id: profile.id } as const;
    const skills = [
      {
        skillId: "00000000-0000-0000-0000-000000000001",
        revision: "1".repeat(64),
        name: "private-report",
        ownerProfileId: profile.id,
      },
    ];
    const job = {
      ...makeCronJob({ sessionTarget: `session:${sessionKey}` }),
      createdActor: actor,
      skillLibrarySelections: skills,
    };
    for (const targetSessionId of ["", "existing-session"]) {
      const ctx = buildSessionEventContext({
        cfg,
        ...eventScope,
        text: "Check the report",
        options: {
          source: "cron",
          scheduledAutomation: {
            occurrence: TEST_SCHEDULED_OCCURRENCE,
            job,
            admissionSource: "operator-schedule",
            assertCurrent: () => {},
          },
        },
        occurrenceId: "scheduled-creation",
        target: { sessionId: targetSessionId, generation: "captured-generation" },
        assertCurrent: () => {},
      });
      expect(ctx.SessionCreation).toEqual({
        via: "cron",
        actor,
        sandbox: "required",
        ...(targetSessionId ? {} : { skillLibrarySelections: skills }),
      });
    }
  });

  it("cleans settled cron events from their captured store", async ({
    signal,
    coldState: state,
  }) => {
    const baseKey = "agent:main:cron:captured-store";
    const runKey = `${baseKey}:run:original`;
    const captured = {
      agentId: "main",
      env: { ...state.env, OPENCLAW_STATE_DIR: state.path("captured-state") },
      storePath: state.path("captured-sessions.sqlite"),
    };
    const replacement = { agentId: "main", env: state.env, storePath: state.storePath };
    openOpenClawStateDatabase({ env: captured.env });
    for (const [scope, sessionId] of [
      [captured, "captured-session"],
      [replacement, "replacement-session"],
    ] as const) {
      await replaceSessionEntry({ ...scope, sessionKey: baseKey }, { sessionId, updatedAt: 1 });
      await replaceSessionEntry(
        { ...scope, sessionKey: runKey },
        {
          sessionId,
          updatedAt: 1,
          cronRunContinuation: {
            lifecycleRevision: "original",
            phase: "ready",
            basePersisted: true,
          },
        },
      );
    }
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot({ ...cfg, session: { store: captured.storePath } });
    const target = await captureTarget("main", runKey, {
      env: captured.env,
    });
    setRuntimeConfigSnapshot({ ...cfg, session: { store: replacement.storePath } });
    const runScope = {
      sessionKey: runKey,
      sessionId: target.sessionId,
      agentId: "main",
      cronRunsByJobId: new Map([["nightly", { nextCheckEnabled: false }]]),
    };
    const claim = claimAgentRunContext("captured-cron-run", runScope, { trackOwner: true });
    const receipt = enqueueEvent("Process completed", {
      agentId: "main",
      sessionKey: runKey,
      source: "exec",
      expectedTarget: target,
    });
    releaseAgentRunContext("captured-cron-run", claim);
    receipt.cancel();
    expect(await withinTest(receipt.settled, signal)).toMatchObject({ status: "cancelled" });
    await withinTest(joinContinuations(), signal);
    expect(loadSessionEntry({ ...captured, sessionKey: runKey })).toBeUndefined();
    expect(loadSessionEntry({ ...captured, sessionKey: baseKey })?.sessionId).toBe(
      "captured-session",
    );
    expect(loadSessionEntry({ ...replacement, sessionKey: runKey })?.sessionId).toBe(
      "replacement-session",
    );
  });

  it("rejects deleted-agent events", async ({ nativeState: state }) => {
    const { env } = state;
    const target = await captureTarget("main", sessionKey, { env });
    {
      using resolution = vi.spyOn(path, "resolve");
      for (let index = 0; index < 10_000; index += 1) {
        assertTargetCurrent(target);
      }
      expect(resolution.mock.calls.length).toBe(0);
    }
    await withAgentDeletion(
      "main",
      async (begin) => {
        const deletion = await begin({
          agentId: "main",
          agentDir: state.agentDir("main"),
          workspaceDir: state.path("workspace"),
          sessionsDir: state.sessionsDir("main"),
          phase: "draining",
        });
        expect(() => assertTargetCurrent(target)).toThrow("Session event owner is being deleted");
        for (const expectedTarget of [target, undefined]) {
          const receipt = enqueueCompletion(expectedTarget);
          await expectStopped(receipt, "failed", "Session event agent is being deleted");
        }
        expect(peekSystemEventEntries(sessionKey)).toEqual([]);
        await deletion.rollback();
      },
      { env },
    );
    expect(() => assertTargetCurrent(target)).not.toThrow();
  });

  it("captures cold events across an empty usage refresh", async ({ coldState: { env } }) => {
    const { refreshCostUsageCacheForAgent } =
      await import("../../infra/session-cost-usage-aggregation.js");
    const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    using reader = interceptReadOwner(async (owner) => {
      expect(owner.source).toBeUndefined();
      await expect(refreshCostUsageCacheForAgent({ agentId: "main", env })).resolves.toBe(
        "refreshed",
      );
      return owner;
    });
    const target = await captureTarget("main", sessionKey, { env });
    expect(target.sessionId).toBe("");
    reader.mockRestore();
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    const prepared = await prepareTarget(target, { createIfMissing: true });
    using held = { [Symbol.dispose]: () => prepared.release() };
    void held;
    prepared.assertCurrent();
    expect((await fs.stat(databasePath)).isFile()).toBe(true);
    const next = await prepareTarget(target, { createIfMissing: true });
    next.release();
    prepared.assertCurrent();
  });

  it("preserves custody through Windows short-path spelling", async ({ coldState: state }) => {
    const root = await fs.realpath(state.path());
    const directory = path.join(root, "EVENT~1");
    const canonicalDirectory = path.join(root, "event-store");
    await fs.mkdir(canonicalDirectory);
    await fs.symlink(canonicalDirectory, directory, "junction");
    const storePath = path.join(directory, "event-store.sqlite");
    setRuntimeConfigSnapshot({
      agents: { entries: { main: {} } },
      session: { store: storePath },
    });
    openOpenClawAgentDatabase({ agentId: "main", path: storePath, env: state.env });
    const originalLstat = fsSync.lstatSync;
    using platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    void platform;
    using lstat = vi
      .spyOn(fsSync, "lstatSync")
      .mockImplementation((pathname, options) =>
        originalLstat(String(pathname) === directory ? canonicalDirectory : pathname, options),
      );
    void lstat;
    using reader = interceptReadOwner((owner) => ({
      ...owner,
      selectedStore: owner.selectedStore && { ...owner.selectedStore, physicalPath: storePath },
    }));
    const target = await captureTarget("main", sessionKey, { env: state.env });
    reader.mockRestore();
    const prepared = await prepareTarget(target, { createIfMissing: true });
    using held = { [Symbol.dispose]: () => prepared.release() };
    void held;
    prepared.assertCurrent();
    const scope = { agentId: "main", storePath, sessionKey, env: state.env };
    const snapshot = await loadReplySessionInitializationSnapshot(scope);
    const committed = await commitReplySessionInitialization({
      ...scope,
      activeSessionKey: sessionKey,
      expectedRevision: snapshot.revision,
      sessionEntry: {
        sessionId: "windows-first-session",
        lifecycleRevision: "first",
        updatedAt: 1,
      },
      bindCreation: prepared.bindCreation,
    });
    expect(committed.ok).toBe(true);
    expect(target).toMatchObject({
      sessionId: "windows-first-session",
      lifecycleRevision: "first",
    });
    prepared.assertCurrent();
  });

  it.for([false, true])(
    "joins cold preparation before cancellation (retained: %s)",
    async (preserve, { signal, coldState: { env } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const prepared = createDeferred();
      const release = createDeferred();
      const cancellation = new AbortController();
      const prepareDatabase = sessionReplacement.prepareSessionEntryReplacementDatabase;
      const preparation = vi
        .spyOn(sessionReplacement, "prepareSessionEntryReplacementDatabase")
        .mockImplementation(async (...args) => {
          await prepareDatabase(...args);
          prepared.resolve();
          cancellation.abort();
          await release.promise;
        });
      const occurrence = preserve
        ? enqueueRequiredSystemEventEntry("Cancelled fresh ingress", { sessionKey })
        : undefined;
      const receipt = enqueueEvent("Cancelled fresh ingress", {
        ...eventScope,
        source: "plugin",
        expectedTarget: target,
        createIfMissing: true,
        abortSignal: cancellation.signal,
        ...(occurrence
          ? { occurrences: [occurrence], preserveOccurrenceOnRejection: true as const }
          : {}),
      });
      let accepted = false;
      let settled = false;
      void receipt.accepted.then(() => {
        accepted = true;
      });
      void receipt.settled.then(() => {
        settled = true;
      });
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            prepared.promise,
            receipt.settled,
            "event never prepared native storage",
          ),
          signal,
        );
        await Promise.resolve();
        expect({ accepted, settled }).toEqual({ accepted: false, settled: false });
        if (occurrence) {
          expect(isSystemEventTurnOwned(sessionKey, occurrence)).toBe(true);
        }
      } finally {
        release.resolve();
        preparation.mockRestore();
        await receipt.settled;
      }
      await expect(receipt.accepted).resolves.toMatchObject({ ok: false });
      await expectStopped(receipt, "cancelled");
      if (occurrence) {
        expect(isSystemEventTurnOwned(sessionKey, occurrence)).toBe(false);
        expect(peekSystemEventEntries(sessionKey)).toEqual([occurrence]);
      }
    },
  );

  it.for(["retained", "revoked", "already-revoked"] as const)(
    "does not prepare cold storage for %s work",
    async (kind, { emptyState: { env } }) => {
      const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
      const target = await captureTarget("main", sessionKey, { env });
      expect(target.sessionId).toBe("");
      await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
      let current = kind !== "already-revoked";
      const enqueue = () =>
        enqueueEvent("Fresh ingress", {
          ...eventScope,
          source: "plugin",
          expectedTarget: target,
          createIfMissing: kind === "retained" ? undefined : true,
          assertAcceptanceCurrent: () => {
            if (!current) {
              throw new Error("Submitting ingress was revoked");
            }
          },
        });
      if (kind === "already-revoked") {
        expect(enqueue).toThrow("Submitting ingress was revoked");
        expect(peekSystemEventEntries(sessionKey)).toEqual([]);
      } else {
        const receipt = enqueue();
        current &&= kind !== "revoked";
        const error = kind === "retained" ? /origin is missing/ : /ingress was revoked/;
        await expect(receipt.accepted).resolves.toMatchObject({
          ok: false,
          error: expect.stringMatching(error),
        });
        await expectStopped(receipt, "failed");
      }
      await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
  it.for(["plugin", "tool_handoff"] as const)(
    "refuses a keyed %s retry while its occurrence is pending",
    async (source, { state: { env } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const contextKey = "tool-handoff:retry";
      const pending = enqueueRequiredSystemEventEntry("Tool result", {
        sessionKey,
        contextKey,
        deliveryContext: target.deliveryContext,
      });
      expect(() =>
        enqueueEvent("Tool result", { ...eventScope, source, contextKey, expectedTarget: target }),
      ).toThrow("an identical occurrence is already pending");
      expect(peekSystemEventEntries(sessionKey)).toEqual([pending]);
    },
  );

  it("batches retained owner authority only for the same requester", async ({ state: { env } }) => {
    setRuntimeConfigSnapshot({
      agents: { entries: { main: {} } },
      channels: { telegram: {} },
      commands: { ownerAllowFrom: ["456", "457"] },
    });
    const capture = (senderId: string) =>
      withGatewayToolCallerIdentity(
        { ...eventScope, requesterOrigin: { sessionKey, messageProvider: "telegram", senderId } },
        () => captureTarget("main", sessionKey, { env, retainRequesterOwner: true }),
      );
    const owner = await capture("456");
    const [sameOwner, guest, otherOwner] = await Promise.all([
      capture("456"),
      capture("789"),
      capture("457"),
    ]);
    expect(combineSessionEventTargetsForHost([owner, sameOwner])).toBeDefined();
    for (const other of [guest, otherOwner]) {
      expect(() => combineSessionEventTargetsForHost([owner, other])).toThrow(
        "requester authority",
      );
    }
  });

  it.for([
    ["a hidden subagent", "agent:main:subagent:helper", {}, false, false],
    ["a thread-bound subagent", "agent:main:subagent:helper", {}, true, undefined],
    [
      "a visible spawned session",
      "agent:main:dashboard:helper",
      { createdVia: "spawn", spawnDepth: 1, spawnedBy: sessionKey },
      false,
      undefined,
    ],
  ] as const)(
    "routes %s's event turns to the chat only when the user sees that session",
    async ([, childKey, spawn, bound, deliver], { state: { env }, onTestFinished }) => {
      if (bound) {
        const adapter = {
          channel: "telegram",
          accountId: "event-account",
          listBySession: (key: string): SessionBindingRecord[] =>
            key === childKey
              ? [
                  {
                    bindingId: "telegram:thread",
                    targetSessionKey: childKey,
                    targetKind: "subagent",
                    conversation: {
                      channel: "telegram",
                      accountId: "event-account",
                      conversationId: "42",
                    },
                    status: "active",
                    boundAt: 1,
                  },
                ]
              : [],
          resolveByConversation: () => null,
        };
        registerSessionBindingAdapter(adapter);
        onTestFinished(() => unregisterSessionBindingAdapter({ ...adapter, adapter }));
      }
      const database = openOpenClawAgentDatabase({ agentId: "main", env });
      writeSessionEntry(database, childKey, {
        sessionId: "child-session",
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({ context: route }),
        ...spawn,
      });
      const target = await captureTarget("main", childKey, { env });
      expect(target.deliveryContext).toEqual(route);
      expect(target.deliver).toBe(deliver);
      expect(captureExecExitDelivery(target, route, true, true)).toEqual(
        deliver === false ? { visibility: "private" } : undefined,
      );
    },
  );

  it("retains store, route and producer limits across lookup", async ({
    state: { env, path: fixturePath, storePath },
  }) => {
    const suppliedEnv = { ...env };
    const toolsAllow = ["read", "exec"];
    let invocationActive = true;
    let producerActive = true;
    const runId = "event-target-private-producer";
    registerAgentRunContext(runId, { agentId: "main", sessionKey, sessionEventDelivery: false });
    const targetPromise = withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
        sessionEventToolsAllow: toolsAllow,
        operationalRunInstance: createOperationalRunInstanceRef(runId),
        receiptAuthority: () => {
          if (!invocationActive) {
            throw new Error("agent tool caller authority is no longer active");
          }
        },
      },
      () =>
        captureTarget("main", sessionKey, {
          env: suppliedEnv,
          assertCurrent: () => {
            if (!producerActive) {
              throw new Error("Background producer retired");
            }
          },
        }),
    );
    clearAgentRunContext(runId);
    suppliedEnv.OPENCLAW_STATE_DIR = fixturePath("later-state");
    const target = await targetPromise;
    toolsAllow.push("message");
    invocationActive = false;

    expect(target).toMatchObject({
      ...eventScope,
      sessionId: "original-session",
      lifecycleRevision: "original-revision",
      storePath,
      deliveryContext: route,
      deliver: false,
      settings: { permissionMode: "full" },
      toolsAllow: ["read", "exec"],
    });
    expect(() => assertTargetCurrent(target)).not.toThrow();
    producerActive = false;
    expect(() => assertTargetCurrent(target)).toThrow("Background producer retired");
    expect(() => enqueueCompletion(target)).toThrow("Background producer retired");
    expect(peekSystemEventEntries(sessionKey)).toEqual([]);
  });

  it.for(["invocation", "producer", "queued producer"] as const)(
    "rejects %s retirement",
    async (owner, { state: { env } }) => {
      let active = true;
      const capture = withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          receiptAuthority: () => {
            if (owner === "invocation" && !active) {
              throw new Error("agent tool caller authority is no longer active");
            }
          },
        },
        () =>
          captureTarget("main", sessionKey, {
            env,
            assertCurrent: () => {
              if (owner !== "invocation" && !active) {
                throw new Error("Background producer retired");
              }
            },
          }),
      );
      if (owner === "queued producer") {
        const receipt = enqueueCompletion(await capture);
        active = false;
        await expectStopped(receipt, "failed", "Background producer retired");
        await joinContinuations();
        expect(receipt.cancel()).toBe(false);
      } else {
        active = false;
        await expect(capture).rejects.toThrow(
          owner === "invocation" ? "no longer active" : "Background producer retired",
        );
      }
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    },
  );

  const capturePrivateParent = async (env: NodeJS.ProcessEnv) => ({
    ...(await captureTarget("main", sessionKey, { env })),
    deliver: false,
    privateParentCompletion: true as const,
  });

  it("ignores the mark in a chat that already gets replies", async ({ state: { env } }) => {
    const target = await captureTarget("main", sessionKey, { env });
    const execDelivery = captureExecExitDelivery(target, route, true, false);
    expect(execDelivery).toBeUndefined();
    expect(
      resolveExecExitDelivery(
        { ...eventScope, source: "exec", execResultStored: true, execDelivery },
        target,
        route,
      ),
    ).toMatchObject({ restricted: false, marked: false, report: false });
  });

  it("withholds a marked result when the default account changes", async ({ state: { env } }) => {
    const plugin = createChannelTestPluginBase({ id: "telegram" });
    let account = "first";
    using loaded = vi.spyOn(loadedChannels, "getLoadedChannelPluginForRead").mockReturnValue({
      ...plugin,
      config: {
        ...plugin.config,
        defaultAccountId: () => account,
      },
    });
    const implicit = { ...route, accountId: undefined };
    const target = {
      ...(await capturePrivateParent(env)),
      deliveryContext: implicit,
    };
    const execDelivery = captureExecExitDelivery(target, implicit, true, false);
    const options = {
      ...eventScope,
      source: "exec" as const,
      execResultStored: true,
      execDelivery,
    };
    expect(resolveExecExitDelivery(options, target, implicit).report).toBe(true);
    account = "second";
    expect(resolveExecExitDelivery(options, target, implicit).report).toBe(false);
    loaded.mockReturnValue(undefined);
    expect(resolveExecExitDelivery(options, target, implicit).report).toBe(false);
  });

  it("withholds a private final after its named account disappears", async ({ state: { env } }) => {
    const named = route.accountId;
    const config = {
      agents: { entries: { main: {} } },
      bindings: [{ agentId: "main", match: { channel: "telegram", accountId: named } }],
    };
    setRuntimeConfigSnapshot({
      ...config,
      channels: { telegram: { accounts: { [named]: { enabled: true } } } },
    });
    const plugin = createChannelTestPluginBase({
      id: "telegram",
      config: { listAccountIds: () => [named] },
    });
    using loaded = vi
      .spyOn(loadedChannels, "getLoadedChannelPluginForRead")
      .mockReturnValue(plugin);
    const target = await capturePrivateParent(env);
    const key = captureExecExitDelivery(target, route, true, false)?.reportRoute;
    expect(key).toBeTruthy();
    const allowed = () => checkExecReportRoute(target, key!, () => {});
    expect(await allowed()).toBe(true);
    setRuntimeConfigSnapshot({ ...config, channels: { telegram: { enabled: true } } });
    expect(await allowed()).toBe(false);
    expect(loaded).toHaveBeenCalledWith("telegram");
  });

  it("keeps private ancestry across recovered exits but never inherits the report request", async ({
    state: { env },
    onTestFinished,
  }) => {
    const resumed = await captureTarget("main", sessionKey, { env });
    const runId = "private-chain";
    registerAgentRunContext(runId, {
      ...eventScope,
      privateParentCompletion: true,
      sessionEventDelivery: false,
    });
    onTestFinished(() => clearAgentRunContext(runId));
    const capture = (disabled = false) =>
      withGatewayToolCallerIdentity(
        {
          ...eventScope,
          operationalRunInstance: createOperationalRunInstanceRef(runId),
          sessionEventDelivery: disabled ? false : undefined,
          receiptAuthority: () => true,
        },
        () => captureTarget("main", sessionKey, { env }),
      );
    const parent = await capture();
    using verified = vi.spyOn(loadedChannels, "getLoadedChannelPluginForRead");
    verified.mockReturnValue(createChannelTestPluginBase({ id: "telegram" }));
    const marked = captureExecExitDelivery(parent, route, true, false);
    const options = {
      ...eventScope,
      source: "exec" as const,
      execResultStored: true,
      execDelivery: marked,
    };
    expect(resolveExecExitDelivery(options, resumed, route)).toMatchObject({
      parent: true,
      report: true,
      restricted: true,
    });
    expect(
      resolveExecExitDelivery({ ...options, execResultStored: false }, parent, route).report,
    ).toBe(true);
    for (const change of [
      { execResultStored: undefined },
      { deliver: false },
      { mcpTask: true },
    ] as const) {
      expect(resolveExecExitDelivery({ ...options, ...change }, parent, route).report).toBe(false);
    }
    for (const execDelivery of [captureExecExitDelivery(parent, route, false, false), undefined]) {
      expect(resolveExecExitDelivery({ ...options, execDelivery }, parent, route).report).toBe(
        false,
      );
    }
    expect(resolveExecExitDelivery(options, resumed, undefined).report).toBe(false);
    expect(resolveExecExitDelivery(options, resumed, { ...route, accountId: "other" }).report).toBe(
      false,
    );
    const disabled = await capture(true);
    expect(captureExecExitDelivery(disabled, route, true, false)).toEqual({
      visibility: "private",
    });
    const mixed = combineSessionEventTargetsForHost([parent, disabled]);
    expect(resolveExecExitDelivery(options, mixed, route).report).toBe(false);
    setRuntimeConfigSnapshot({
      agents: { entries: { main: {} } },
      messages: { visibleReplies: "message_tool" },
    });
    expect(captureExecExitDelivery(await capture(), route, true, false)).toEqual({
      visibility: "private",
    });
  });

  it.for(["subagent", "acp", "dashboard"])(
    "keeps a spawned %s worker's exec wake internal even when it has children",
    async (kind, { state: { env }, onTestFinished }) => {
      const childKey = `agent:main:${kind}:worker`;
      await replaceSessionEntry(
        { agentId: "main", sessionKey: childKey, env },
        {
          sessionId: kind,
          updatedAt: 1,
          spawnDepth: 1,
          spawnedBy: sessionKey,
          ...(kind === "acp" ? {} : { subagentRole: "leaf" as const }),
          delivery: normalizeSessionDeliveryState({ context: route }),
        },
      );
      registerAgentRunContext(kind, {
        agentId: "main",
        sessionKey: childKey,
        sessionEventDelivery: false,
        privateParentCompletion: true,
      });
      onTestFinished(() => clearAgentRunContext(kind));
      const target = await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: childKey,
          operationalRunInstance: createOperationalRunInstanceRef(kind),
          receiptAuthority: () => true,
        },
        () => captureTarget("main", childKey, { env }),
      );
      expect(target.deliver).toBe(false);
      expect(target.privateParentCompletion).toBeUndefined();
    },
  );

  it("cancels pending occurrences when queues close", async ({ state: { env } }) => {
    const target = await captureTarget("main", sessionKey, { env });
    const suspension = gatewayWork.tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension?.commit()).toBe(true);
    try {
      const receipt = enqueueCompletion(target);
      expect(peekSystemEventEntries(sessionKey).map((event) => event.id)).toEqual([receipt.id]);
      resetSystemEventsForTest();

      await expectStopped(receipt, "cancelled");
      await expect(receipt.accepted).resolves.toMatchObject({ ok: false });
      expect(receipt.cancel()).toBe(false);
      expect(gatewayWork.getGatewaySuspendAdmissionPhase()).toBe("prepared");
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    } finally {
      suspension?.release();
    }
  });

  it("stops retrying a saved command result when the role refuses the session access program", async ({
    receiptState: { env },
  }) => {
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "guest",
      scopes: ["operator.write"],
      rolePolicy: { sessionAccessCap: "none", sandboxRequired: false, agents: "*" },
    });
    const target = await captureTarget("main", sessionKey, { env, operatorAuthority });
    dispatch.mockImplementationOnce(async ({ replyOptions }) => {
      assertOperatorAccessProgramAllowed(replyOptions?.operatorAuthority, "daybreak_blue");
      throw new Error("Expected the access check to refuse the turn");
    });

    const receipt = enqueueCompletion(target, { execResultStored: true });
    await expectStopped(receipt, "failed", "Choose Standard");
    await expect(receipt.settled).resolves.toMatchObject({
      admissionDeferred: false,
      retryable: false,
    });
    expect(peekSystemEventEntries(sessionKey)).toEqual([]);
  });

  it("keeps declined private exec output with its retry owner, not the next turn", async ({
    state: { env },
  }) => {
    const check = async (
      target: Awaited<ReturnType<typeof captureTarget>>,
      options: Parameters<typeof enqueueCompletion>[1],
      attempts: number,
      passive: boolean,
    ) => {
      let refusals = 0;
      const receipt = enqueueCompletion(target, {
        ...options,
        assertAcceptanceCurrent: () => {
          if (
            peekSystemEventEntries(sessionKey).some((e) => isSystemEventTurnOwned(sessionKey, e))
          ) {
            refusals++;
            throw new GatewayOperatorAccessUnavailableError();
          }
        },
      });
      await expectStopped(receipt, "failed");
      if (options?.execResultStored) {
        await expect(receipt.settled).resolves.toMatchObject({ retryable: true });
      }
      const nextInput = await drainFormattedSystemEvents({
        ...eventScope,
        cfg: {},
        isMainSession: false,
        isNewSession: false,
      });
      expect(nextInput?.includes("Process completed") ?? false).toBe(passive);
      expect(refusals).toBe(attempts);
    };
    const channel = await captureTarget("main", sessionKey, { env });
    await check(
      channel,
      { execResultStored: true, deliveryContext: { channel: "webchat", to: sessionKey } },
      1,
      false,
    );
    await check(channel, { deliver: false }, 2, false);
    await check(channel, { execResultStored: true }, 1, false);
    await check(channel, {}, 1, true);

    await replaceSessionEntry(eventScope, { sessionId: "internal-chat", updatedAt: 1 });
    const internal = await captureTarget("main", sessionKey, { env });
    expect(internal.deliveryContext).toBeUndefined();
    await check(internal, { execResultStored: true }, 1, false);
    await check(internal, {}, 2, false);
  });

  it.for([
    ["reset", null],
    ["stop", "user-stop"],
    ["refusal", "failed"],
    ["rpc", "user-stop"],
    ["authority-revoked", "revoked"],
    ["reset-revoked", "revoked"],
    ["policy", null],
    ["policy-stop", "user-stop"],
    ["policy-revoked", "revoked"],
  ] as const)(
    "settles a staged command before admission after %s",
    async ([cause, endCause], { receiptState: { env, storePath }, signal, onTestFinished }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const to = chatRef({ ...eventScope, storePath });
      const item = { to, id: "exec:staged", kind: "exec", text: "Process completed" } as const;
      await owe(item);
      const sessionId = target.sessionId;
      const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
      onTestFinished(() => operation.complete());
      const source = new AbortController();
      const policy = cause.startsWith("policy");
      let changed = false;
      dispatch.mockImplementationOnce(async ({ replyOptions }) => {
        replyOptions!.onReplyOperationOwned?.(operation);
        const execution = replyOptions!.internalEventExecution!;
        const recorder = createUserTurnTranscriptRecorder({
          message: {
            role: "user",
            content: item.text,
            timestamp: 1,
            idempotencyKey: item.id,
            provenance: { kind: "internal_system", sourceTool: "exec" },
          },
          target: {
            ...eventScope,
            sessionId: "original-session",
            storePath,
            sessionEntry: loadSessionEntry({ ...eventScope, storePath }),
          },
          trackInputCompletion: true,
        });
        if (cause === "rpc" || cause === "authority-revoked") {
          const stage = recorder.stageApproved!;
          recorder.stageApproved = async (options) => {
            const staged = await stage(options);
            source.abort(createAgentRunDirectAbortError(cause));
            return staged;
          };
        }
        await execution.prepareInput!(recorder, source.signal);
        if (policy) {
          setRuntimeConfigSnapshot({
            agents: { entries: { main: {} } },
            tools: { deny: ["write"] },
          });
          try {
            execution.assertCurrent!();
          } catch (error) {
            changed =
              error instanceof Error &&
              error.message.includes("Session event configuration changed");
            if (cause === "policy-stop" || cause === "policy-revoked") {
              source.abort(
                createAgentRunDirectAbortError(
                  cause === "policy-stop" ? "user-stop" : "authority-revoked",
                ),
              );
            }
            throw error;
          }
        }
        if (cause === "reset-revoked") {
          replyOptions!.onReplyOperationAdmitted?.(operation);
        }
        if (cause === "reset" || cause === "stop" || cause === "reset-revoked") {
          operation.abort(createAgentRunDirectAbortError("reset"));
        }
        if (cause === "reset-revoked") {
          source.abort(createAgentRunDirectAbortError("authority-revoked"));
          operation.complete();
        } else if (cause === "stop") {
          source.abort(createAgentRunDirectAbortError("user-stop"));
        }
        return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      });
      const receipt = enqueueCompletion(target, { execResultStored: true, sourceTurnId: item.id });
      const outcome = await withinTest(receipt.settled, signal);
      const pending = endCause === null;
      expect(outcome.executionStarted).toBe(false);
      expect(changed).toBe(policy);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(outcome.admissionDeferred).toBe(pending);
      expect(await readPendingOwed(item)).toEqual(pending ? item : undefined);
      const rows = openOpenClawAgentDatabase({ agentId: "main", env })
        .db.prepare("SELECT state, end_cause FROM session_pending_inputs")
        .all();
      expect(rows).toEqual([{ state: pending ? "queued" : "cancelled", end_cause: endCause }]);
    },
  );

  it("passes the owning reset reason through a command's adoption", async ({
    receiptState: { env },
    signal,
    onTestFinished,
  }) => {
    const target = await captureTarget("main", sessionKey, { env });
    const sessionId = target.sessionId;
    const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    onTestFinished(() => operation.complete());
    const reset = createAgentRunDirectAbortError("reset");
    dispatch.mockImplementationOnce(async ({ replyOptions }) => {
      replyOptions!.onReplyOperationAdmitted?.(operation);
      try {
        await replyOptions!.turnAdoptionLifecycle!.onAdopted();
      } finally {
        operation.complete();
      }
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    });
    const receipt = enqueueCompletion(target, {
      execResultStored: true,
      onAdopted: async () => {
        operation.abort(reset);
      },
    });
    await withinTest(receipt.settled, signal);
    await expect(dispatch.mock.results[0]?.value).rejects.toBe(reset);
  });

  it.for([
    ["restart", "queued"],
    ["reset", "queued"],
    ["provider-review", "queued"],
    ["placement-move", "queued"],
    ["interrupt", "queued"],
    ["read by the agent", "cancelled", "user-stop"],
    ["rpc", "cancelled", "user-stop"],
    ["user-stop", "cancelled", "user-stop"],
    ["authority-revoked", "cancelled", "revoked"],
  ] as const)(
    "a waiting result without a running turn ends its row after %s as %s",
    async ([ending, state, endCause = null], { receiptState: { env, storePath } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const waiting = new AbortController();
      const queued = createDeferred<NonNullable<GetReplyOptions["turnAdoptionLifecycle"]>>();
      dispatch.mockImplementationOnce(async ({ replyOptions }) => {
        const lifecycle = replyOptions!.turnAdoptionLifecycle!;
        lifecycle.onDeferred?.();
        await replyOptions!.internalEventExecution!.prepareInput!(
          createUserTurnTranscriptRecorder({
            message: { role: "user", content: "Process completed", timestamp: 1 },
            target: {
              agentId: "main",
              sessionId: "original-session",
              sessionKey,
              storePath,
              sessionEntry: loadSessionEntry({ ...eventScope, storePath }),
            },
          }),
          waiting.signal,
        );
        queued.resolve(lifecycle);
        return {
          queuedFinal: false,
          counts: { tool: 0, block: 0, final: 0 },
          deferredToActiveRun: "followup",
        };
      });
      const rows = () =>
        openOpenClawAgentDatabase({ agentId: "main", env })
          .db.prepare("SELECT state, end_cause FROM session_pending_inputs")
          .all();
      const receipt = enqueueCompletion(target, { execResultStored: true });
      const lifecycle = await queued.promise;
      await receipt.accepted;
      expect(rows()).toEqual([{ state: "queued", end_cause: null }]);
      if (ending === "read by the agent") {
        receipt.cancel();
      } else {
        waiting.abort(
          ending === "restart"
            ? createAgentRunRestartAbortError()
            : state === "cancelled"
              ? createAgentRunDirectAbortError(ending)
              : createCausedAbortError(ending),
        );
      }
      await lifecycle.onAbandoned?.();
      await lifecycle.onSettled?.();
      const outcome = await receipt.settled;
      expect(outcome.admissionDeferred).toBe(state === "queued" && ending !== "restart");
      // The shutdown that follows must not bring a finished row back.
      waiting.abort(createAgentRunRestartAbortError());
      expect(rows()).toEqual([{ state, end_cause: endCause }]);
    },
  );

  it("asks for another try when a reset arrives while the result is being claimed", async ({
    receiptState: { env },
  }) => {
    const target = await captureTarget("main", sessionKey, { env });
    dispatch.mockImplementationOnce(async ({ replyOptions }) => {
      await replyOptions!.internalEventExecution!.prepareInput!(
        createUserTurnTranscriptRecorder({
          message: { role: "user", content: "Process completed", timestamp: 1 },
          target: () => undefined,
        }),
        AbortSignal.abort(createAgentRunDirectAbortError("reset")),
      );
      throw new Error("an interrupted claim must not start a turn");
    });
    const receipt = enqueueCompletion(target, { execResultStored: true });
    await expect(receipt.settled).resolves.toMatchObject({
      executionStarted: false,
      admissionDeferred: true,
    });
  });

  it.for(["reject", "cancel", "removed"] as const)(
    "preserves passive occurrences after %s settlement",
    async (boundary, { state: { env } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const occurrence = enqueueRequiredSystemEventEntry("Deferred hook", { sessionKey });
      if (!occurrence) {
        throw new Error("Expected deferred hook occurrence");
      }
      if (boundary === "reject") {
        gatewayWork.markGatewayRestartDraining();
      }
      const receipt = enqueueEvent(occurrence.text, {
        ...eventScope,
        source: "hook",
        expectedTarget: target,
        occurrences: [occurrence],
        preserveOccurrenceOnRejection: true,
      });
      if (boundary === "cancel") {
        expect(receipt.cancel()).toBe(true);
      } else if (boundary === "removed") {
        resetSystemEventsForTest();
      }
      await expect(receipt.accepted).resolves.toMatchObject({ ok: false });
      await expectStopped(receipt, "cancelled");
      if (boundary === "reject") {
        await expect(receipt.settled).resolves.toMatchObject({
          terminalOutcome: { stopReason: "restart" },
          interruptedByRestart: true,
        });
      }
      expect(isSystemEventTurnOwned(sessionKey, occurrence)).toBe(false);
      expect(peekSystemEventEntries(sessionKey)).toEqual(
        boundary === "removed" ? [] : [occurrence],
      );
    },
  );
});

it("retains one requester until pre-admission cancellation", async ({ signal, state: { env } }) => {
  const release = vi.fn();
  const retain = vi.fn(() => release);
  const guest = createTestOperatorAuthority({
    profileId: "guest",
    scopes: ["operator.write"],
    retain,
  });
  const admin = createTestOperatorAuthority({
    profileId: "admin",
    scopes: ["operator.admin"],
  });
  const target = await captureTarget("main", sessionKey, {
    env,
    operatorAuthority: guest,
  });
  const other = await captureTarget("main", sessionKey, {
    env,
    operatorAuthority: admin,
  });
  expect(() => combineSessionEventTargetsForHost([target, other])).toThrow(
    "different captured destinations",
  );
  const receipt = enqueueCompletion(target);
  expect(receipt.cancel()).toBe(true);
  await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
    status: "cancelled",
    executionStarted: false,
  });
  expect(retain).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

describe("session event requester origin", () => {
  const makeOrigin = (overrides: Record<string, unknown> = {}) =>
    captureRequesterOrigin({
      sessionKey,
      messageProvider: "telegram",
      agentAccountId: "event-account",
      conversationId: "-100001",
      messageThreadId: 42,
      senderId: "1002",
      ...overrides,
    })!;
  const alice = makeOrigin();
  const noConv = makeOrigin({ conversationId: undefined });
  const bare = makeOrigin({ conversationId: undefined, senderId: undefined });
  const topicOrigin = makeOrigin({ conversationId: "-100123", messageThreadId: 77 });
  const topicRoute: DeliveryContext = {
    channel: "telegram",
    to: "telegram:-100123:direct-topic:77",
    accountId: "event-account",
  };
  const dmRoute: DeliveryContext = {
    channel: "discord",
    to: "user:1002",
    accountId: "event-account",
  };
  const discordDm = makeOrigin({
    messageProvider: "discord",
    chatType: "direct",
    conversationId: "dm-999",
    messageThreadId: undefined,
  });

  const threadOrigin = makeOrigin({
    messageProvider: "discord",
    chatType: "channel",
    conversationId: "parent-1",
    messageThreadId: "thread-1",
  });
  const threadRoute: DeliveryContext = {
    channel: "discord",
    to: "channel:thread-1",
    accountId: "event-account",
  };

  type OriginOpts = {
    source?: SessionEventOptions["source"];
    callerKey?: string;
    origin?: RequesterOrigin;
    runId?: string;
    scheduled?: true;
    inherited?: RequesterOrigin;
    delivery?: DeliveryContext | null;
    lazy?: true;
    principalTurn?: boolean;
    unattested?: true;
    inheritedEligible?: true;
    narrowed?: true;
  };

  async function withCaller<T>(
    {
      callerKey = sessionKey,
      origin = alice,
      runId,
      scheduled,
      inherited,
      unattested,
      inheritedEligible,
      narrowed,
    }: OriginOpts,
    run: () => Promise<T> | T,
  ): Promise<T> {
    if (runId) {
      claimAgentRunContext(runId, {
        agentId: "main",
        sessionKey: callerKey,
        sessionEventScheduledOrigin: scheduled,
        sessionEventRequesterOrigin: inherited,
        sessionEventRequesterSteerEligible: inheritedEligible,
      });
    }
    try {
      return await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: callerKey,
          requesterOrigin: origin,
          ...(unattested ? {} : { sessionEventSteerEligible: true as const }),
          ...(narrowed ? { sessionEventSteerNarrowed: () => true } : {}),
          operationalRunInstance: runId ? createOperationalRunInstanceRef(runId) : undefined,
        },
        run,
      );
    } finally {
      if (runId) {
        clearAgentRunContext(runId);
      }
    }
  }

  const originCases: Array<[string, OriginOpts, RequesterOrigin | undefined]> = [
    ["visible exec wake keeps origin", { source: "exec" }, alice],
    ["lazy plugin wake keeps origin", { source: "plugin", lazy: true }, alice],
    ["unattested caller keeps origin without eligibility", { unattested: true }, alice],
    [
      "chained wake inherits",
      {
        runId: "w1",
        inherited: alice,
        inheritedEligible: true,
        origin: noConv,
        principalTurn: false,
      },
      alice,
    ],
    [
      "chained wake after the current turn narrowed tools stays ineligible",
      {
        runId: "w4",
        inherited: alice,
        inheritedEligible: true,
        narrowed: true,
        unattested: true,
        origin: noConv,
        principalTurn: false,
      },
      alice,
    ],
    [
      "chained wake from an unattested producer stays ineligible",
      { runId: "w3", inherited: alice, origin: noConv, principalTurn: false },
      alice,
    ],
    [
      "chained bare drops",
      { runId: "w2", inherited: alice, origin: bare, principalTurn: true },
      undefined,
    ],
    ["direct-topic keeps", { delivery: topicRoute, origin: topicOrigin }, topicOrigin],
    [
      "bad topic drops",
      { delivery: { ...topicRoute, threadId: 88 }, origin: topicOrigin },
      undefined,
    ],
    ["direct-DM keeps", { delivery: dmRoute, origin: discordDm }, discordDm],
    ["Discord thread keeps", { delivery: threadRoute, origin: threadOrigin }, threadOrigin],
    [
      "another Discord thread drops",
      { delivery: { ...threadRoute, to: "channel:thread-2" }, origin: threadOrigin },
      undefined,
    ],
    [
      "another bot in the Discord thread drops",
      { delivery: { ...threadRoute, accountId: "second-bot" }, origin: threadOrigin },
      undefined,
    ],
    [
      "chat named like the topic drops",
      { delivery: { ...topicRoute, to: "telegram:77" }, origin: topicOrigin },
      undefined,
    ],
    ["cross-session drops", { callerKey: "agent:main:other" }, undefined],
    ["private wake drops", { delivery: null }, undefined],
    ["mismatched peer drops", { delivery: { ...route, to: "1003" } }, undefined],
    ["scheduled caller drops", { runId: "s1", scheduled: true }, undefined],
    ["cron source drops", { source: "cron" }, undefined],
  ];

  it("keeps the sender of a turn that has no conversation of its own", ({
    receiptState: { env },
  }) =>
    withCaller({ origin: { ...noConv, senderName: "Alice" } }, async () => {
      const target = await captureTarget("main", sessionKey, {
        env,
        retainRequesterOwner: true,
      });
      expect(readSessionEventTargetRequesterOrigin(target)).toBeUndefined();
      expect(readSessionEventTargetTurnSender(target)?.senderName).toBe("Alice");
    }));

  it.for(["ordinary", "mcp", "scheduled"] as const)(
    "preserves the model-policy origin facts for a completed %s result",
    async (kind, { receiptState: { env }, signal }) => {
      const target = await withCaller(
        { runId: `completion-${kind}`, scheduled: kind === "scheduled" ? true : undefined },
        () => captureTarget("main", sessionKey, { env, retainScheduledOrigin: true }),
      );
      const receipt = enqueueEvent("Finished result", {
        ...eventScope,
        source: "exec",
        expectedTarget: target,
        execResultStored: true,
        mcpTask: kind === "mcp" ? true : undefined,
      });
      await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
        error: expect.stringContaining("Unexpected reply dispatch"),
      });
      expect(dispatch).toHaveBeenCalledOnce();
      const call = dispatch.mock.calls[0]?.[0];
      expect(call?.ctx.InputProvenance).toMatchObject({
        kind: "internal_system",
        sourceTool: "exec",
      });
      expect(call?.ctx.InputProvenance?.mcpTask).toBe(kind === "mcp" ? true : undefined);
      expect(call?.replyOptions?.internalEventExecution?.execCompletion).toBe(true);
      expect(call?.replyOptions?.internalEventExecution?.scheduledOrigin).toBe(
        kind === "scheduled" ? true : undefined,
      );
    },
  );

  it.for(originCases)(
    "%s",
    async ([_name, opts, expectedOrigin], { receiptState: { env, storePath }, signal }) => {
      if (opts.delivery !== undefined) {
        await replaceSessionEntry(
          { ...eventScope, storePath },
          {
            sessionId: "original-session",
            lifecycleRevision: "original-revision",
            updatedAt: 2,
            delivery: opts.delivery
              ? normalizeSessionDeliveryState({ context: opts.delivery })
              : undefined,
            permissionMode: "full",
          },
        );
      }
      const enqueueOpts: SessionEventOptions = { ...eventScope, source: opts.source ?? "exec" };
      const receipt = opts.lazy
        ? await withCaller(opts, () => enqueueEvent("Wake event", enqueueOpts))
        : enqueueEvent("Wake event", {
            ...enqueueOpts,
            expectedTarget: await withCaller(opts, () =>
              captureTarget("main", sessionKey, { env }),
            ),
          });
      await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
        error: expect.stringContaining("Unexpected reply dispatch"),
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
      const call = dispatch.mock.calls[0]?.[0];
      expect(call?.replyOptions?.internalEventExecution?.requesterOrigin).toEqual(expectedOrigin);
      const expectedEligible =
        expectedOrigin &&
        (opts.inherited ? opts.inheritedEligible && !opts.narrowed : !opts.unattested);
      expect(call?.replyOptions?.internalEventExecution?.requesterSteerEligible).toBe(
        expectedEligible ? true : undefined,
      );
      if (opts.principalTurn !== undefined) {
        expect(call?.replyOptions?.sessionPrincipalTurn).toBe(opts.principalTurn);
      }
    },
  );

  it("combines targets: keeps matching origin across default-account spellings and drops mismatch", async ({
    state: { env },
  }) => {
    const capture = (origin: RequesterOrigin, unattested?: true) =>
      withCaller({ origin, unattested }, () => captureTarget("main", sessionKey, { env }));
    const defaultAlice = makeOrigin({ agentAccountId: "default" });
    const [a1, a2, bob, unattested] = await Promise.all([
      capture(defaultAlice),
      capture(makeOrigin({ agentAccountId: undefined, messageThreadId: "42" })),
      capture(makeOrigin({ agentAccountId: "default", senderId: "1003" })),
      capture(defaultAlice, true),
    ]);
    const read = (pair: [typeof a1, typeof a1]) =>
      readSessionEventTargetRequesterOrigin(combineSessionEventTargetsForHost(pair));
    const eligible = (pair: [typeof a1, typeof a1]) =>
      readSessionEventTargetRequesterSteerEligible(combineSessionEventTargetsForHost(pair));
    expect(read([a1, a2])).toEqual(defaultAlice);
    expect(eligible([a1, a2])).toBe(true);
    expect(read([a1, bob])).toBeUndefined();
    expect(eligible([a1, bob])).toBeUndefined();
    expect(read([unattested, a1])).toEqual(defaultAlice);
    expect(eligible([unattested, a1])).toBeUndefined();
    expect(eligible([a1, unattested])).toBeUndefined();
  });
});
