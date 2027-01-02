import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { createCronRegressionState } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { acceptCompactionSuccessor } from "../../agents/embedded-agent-runner/compaction-successor.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { FailoverError } from "../../agents/failover/error.js";
import { assembleHarnessContextEngine } from "../../agents/harness/context-engine-lifecycle.js";
import { createContextEngine } from "../../agents/harness/context-engine-lifecycle.test-support.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../../agents/run-termination.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import { WorkspaceAccessUnavailableError } from "../../agents/workspace-access.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/outbound.types.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-writable.js";
import { listSessionPendingInputs } from "../../config/sessions/session-pending-input-history.js";
import type { ContextEngine } from "../../context-engine/types.js";
import { resolveAdmittedCronCompletionStatus } from "../../cron/completion-status.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { resolveCronRunAdmissionSource } from "../../cron/run-authority.js";
import { resolveCronRunErrorReason } from "../../cron/run-error-reason.js";
import { unadmittedScheduledOccurrence } from "../../cron/scheduled-occurrence.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import type { DeferredCronNotifications } from "../../cron/service/state.js";
import { applyJobResult } from "../../cron/service/timer-outcomes.js";
import { resolveDeliveryState } from "../../cron/service/timer-trigger.js";
import { runCronSessionTurn } from "../../cron/session-run.js";
import type { CronStoredJob } from "../../cron/types.js";
import { createChatAbortSignalReason } from "../../gateway/chat-abort.js";
import {
  OperatorRefusalError,
  operatorRefusalText,
  readOperatorRefusalCause,
} from "../../gateway/operator-refusal.js";
import { createScheduledGatewayRunner } from "../../gateway/scheduled-run-gateway-context.js";
import { runGatewayCronSessionEvent } from "../../gateway/server-cron-event-dispatch.js";
import { createGatewayCronTargetResolver } from "../../gateway/server-cron-targets.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import { scheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import {
  enqueueAutomationSystemEvent,
  peekDeliverableSystemEventEntries,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import * as globalHooks from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import {
  noteReplyOperationJoinedChannelInput,
  noteReplyOperationSourceReply,
  noteReplyOperationSteeredUserInput,
} from "../../sessions/reply-operation-steered-input.js";
import { abortSessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { acknowledgeReplySessionTransition } from "../../sessions/session-controller.session-reader.js";
import { captureSessionControllerStop } from "../../sessions/session-controller.stop.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { bindRequesterProfile } from "../requester-profile.js";
import * as agentExecution from "./agent-runner-execution.js";
import { admitReplyTurn, runWithReplyOperationLifecycleAdmission } from "./reply-turn-admission.js";
import * as eventContext from "./session-event-context.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import {
  configureEventState,
  runEventFixture,
  startEmbeddedTurn,
} from "./session-event.test-support.js";
import * as sessionUpdates from "./session-updates.js";

// mock-isolation: Only model decisions are synthetic; tool, controller and storage owners stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const model = vi.mocked(runEmbeddedAgent);
const summary = "Report ready.";
const failure = "Synthetic automation failed.";
const toolWarning = "⚠️ Exec failed (exit 1)";
const request = "Check the synthetic report.";
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

function runScheduledEvent(
  state: OpenClawTestState,
  signal: AbortSignal,
  job: CronStoredJob,
  text: string,
  occurrence = TEST_SCHEDULED_TURN.occurrence,
  onLaneWait?: Parameters<typeof runGatewayCronSessionEvent>[0]["onLaneWait"],
) {
  return runGatewayCronSessionEvent(
    {
      ...TEST_SCHEDULED_TURN,
      occurrence,
      onLaneWait,
      job,
      text,
      deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
      abortSignal: signal,
    },
    createGatewayCronTargetResolver(state.env, { warn() {} }).resolveCronTarget,
  );
}

it("records operation-only Stop for a staged event before execution", async ({ signal }) => {
  await withOpenClawTestState(
    { label: "session-event-operation-stop", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      await configureEventState(state, completionConfig(state.workspaceDir));
      const target = { agentId: "main", sessionKey: "agent:main:event-operation-stop" };
      await replaceSessionEntry(target, {
        sessionId: "event-operation-stop",
        permissionMode: "full",
        updatedAt: 1,
      });
      using execution = vi
        .spyOn(agentExecution, "executeAgentTurn")
        .mockImplementationOnce(async (params) => {
          expect(
            params.followupRun.userTurnTranscriptRecorder?.getPendingInputMessage?.(),
          ).toBeDefined();
          expect(expectDefined(params.replyOperation, "event operation").abortByUser()).toBe(true);
          throw new Error("execution refused after user Stop");
        });
      try {
        const expectedTarget = await captureSessionEventTargetForHost(
          target.agentId,
          target.sessionKey,
        );
        const receipt = enqueueSessionEventForHost("Stop this queued event", {
          ...target,
          source: "restart",
          expectedTarget,
          abortSignal: signal,
          deliver: false,
        });
        await withinTest(receipt.settled, signal);
        expect(execution).toHaveBeenCalledOnce();
        expect(signal.aborted).toBe(false);
        expect(
          await listSessionPendingInputs({
            ...target,
            sessionId: expectedTarget.sessionId,
            storePath: expectedTarget.storePath,
          }),
        ).toMatchObject({ items: [{ state: "cancelled", endCause: "user-stop" }] });
      } finally {
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
      }
    },
  );
});

async function queueOneShotWebhook(state: OpenClawTestState, signal: AbortSignal) {
  const { cfg, scope } = await prepareAutomationSession(state, "notice");
  const due = Date.now();
  const job = silentJob("notice", scope.sessionKey, request, due);
  job.state.runningAtMs = due;
  const text = "Import finished";
  const gateway = () => createGatewayCronTargetResolver(state.env, { warn() {} });
  await gateway().deferSessionEvent(text, job, undefined, () => {}, due);
  return {
    text,
    run: () =>
      runCronSessionTurn({
        ...TEST_SCHEDULED_TURN,
        ...scope,
        cfg,
        job,
        text: request,
        deliveryAttemptFence: null,
        abortSignal: signal,
      }),
    async restore() {
      resetSystemEventsForTest();
      await gateway().restoreDeferredSessionEvents(job);
      return peekSystemEventEntries(scope.sessionKey).map((event) => event.text);
    },
  };
}

it("does not replay a queued webhook after a transcript hook reads and blocks it", ({
  signal,
  onTestFinished,
}) =>
  runEventFixture("notice-retry", onTestFinished, async (state) => {
    onTestFinished(resetSystemEventsForTest);
    const notice = await queueOneShotWebhook(state, signal);
    const block = vi.fn((_event: unknown) => ({ block: true }));
    globalHooks.initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_message_write", handler: block }]),
    );
    onTestFinished(globalHooks.resetGlobalHookRunner);
    await notice.run();
    expect(JSON.stringify(block.mock.calls)).toContain(notice.text);
    expect(await notice.restore()).toEqual([]);
  }));

it.for(["before", "after"] as const)(
  "delivers a one-shot webhook once when the runner stops %s the inbox write",
  (phase, { signal, onTestFinished }) =>
    runEventFixture("notice-assembly", onTestFinished, async (state) => {
      onTestFinished(resetSystemEventsForTest);
      const notice = await queueOneShotWebhook(state, signal);
      const assemble = vi.fn<ContextEngine["assemble"]>(async ({ messages }) => ({
        messages,
        estimatedTokens: 0,
      }));
      const engine = createContextEngine({ assemble });
      const operations = await import("../../plugin-state/plugin-state-operation.js");
      const remove = operations.deletePluginStateKeys;
      const runner = new AbortController();
      model.mockReset().mockImplementation(async (params) => {
        const attempt = runner.signal.aborted ? signal : runner.signal;
        await assembleHarnessContextEngine({
          contextEngine: engine,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          modelId: "test",
          messages: [],
          prompt: params.prompt,
          abortSignal: attempt,
          beforePrompt: scheduledNoticePrompt(params.runId, attempt),
        });
        return { payloads: [{ text: summary }], meta: { durationMs: 1 } };
      });
      {
        using _ = vi
          .spyOn(operations, "deletePluginStateKeys")
          .mockImplementationOnce(async (...args) => {
            if (phase === "before") {
              runner.abort();
            }
            await remove(...args);
            runner.abort();
          });
        expect(await notice.run()).toMatchObject({
          status: "error",
          executionStarted: phase === "after",
        });
      }
      expect(runner.signal.aborted).toBe(true);
      if (phase === "before") {
        expect(assemble).not.toHaveBeenCalled();
        expect(await notice.restore()).toEqual([notice.text]);
        expect(await notice.run()).toMatchObject({ status: "ok" });
      }
      expect(assemble).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ prompt: expect.stringContaining(notice.text) }),
      );
      expect(await notice.restore()).toEqual([]);
    }),
);

it.for([
  ["reminder", { kind: "systemEvent", text: request }, true],
  ["reminder made in that other chat", { kind: "systemEvent", text: request }, false],
  ["agent turn", { kind: "agentTurn", message: request }, false],
] as const)(
  "checks who may use a chat's own workspace after an edit from another chat: %s",
  ([label, payload, runs], { signal, onTestFinished }) =>
    runEventFixture("edited-from-chat", onTestFinished, async (state) => {
      const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
      const scope = { agentId: "main", sessionKey: "agent:main:main" };
      const project = path.join(state.workspaceDir, "project");
      await fs.mkdir(project, { recursive: true });
      await replaceSessionEntry(scope, {
        sessionId: "main-session",
        updatedAt: Date.now(),
        permissionMode: "full",
        spawnedCwd: project,
      });
      model.mockReset().mockImplementation(async (params) => {
        await admitModelTurn(params);
        return { payloads: [{ text: summary }], meta: { durationMs: 1 } };
      });
      const job: CronStoredJob = {
        ...makeCronJob({ agentId: "main", sessionTarget: "main", delivery: { mode: "none" } }),
        payload,
        ...(label === "reminder made in that other chat"
          ? { owner: { agentId: "main", sessionKey: "agent:main:other" } }
          : {}),
        toolsAllowProvenance: {
          version: 1,
          source: "authenticated-requester",
          channelRequester: {
            version: 1,
            channel: "telegram",
            accountId: "default",
            senderId: "123",
          },
        },
      };
      const result = await runCronSessionTurn({
        ...TEST_SCHEDULED_TURN,
        ...scope,
        admissionSource: resolveCronRunAdmissionSource(job),
        cfg,
        job,
        text: request,
        deliveryAttemptFence: null,
        abortSignal: signal,
      });
      expect(model.mock.calls.length, result.error).toBe(runs ? 1 : 0);
      if (runs) {
        expect(result.status).toBe("ok");
        expect(model.mock.calls[0]?.[0].cwd).toBe(project);
      } else {
        expect(result.error).toContain("can only use the workspace of the conversation");
      }
    }),
);

it.for(["stop", "custody-changed"] as const)(
  "settles a scheduled notice when dispatch is reported after %s",
  (reason, { signal, onTestFinished }) =>
    runEventFixture("scheduled-dispatch-stop", onTestFinished, async (state) => {
      const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
      const scope = { agentId: "main", sessionKey: "agent:main:scheduled-dispatch-stop" };
      await replaceSessionEntry(scope, { sessionId: "scheduled-dispatch-stop", updatedAt: 1 });
      const job = makeCronJob({
        agentId: scope.agentId,
        sessionTarget: `session:${scope.sessionKey}`,
      });
      let stopped = false;
      let current = true;
      const assertCurrent = () => {
        if (!current) {
          throw new Error("notice custody changed");
        }
      };
      const onSettled = vi.fn();
      enqueueAutomationSystemEvent(
        "pending notice",
        { sessionKey: resolveSystemEventQueueKey(scope.sessionKey, scope.agentId) },
        {
          jobId: job.id,
          assertCurrent,
          onSettled,
        },
      );
      using execution = vi
        .spyOn(agentExecution, "executeAgentTurn")
        .mockImplementationOnce(async (params) => {
          const event = expectDefined(
            params.followupRun.run.internalEventExecution,
            "scheduled event",
          );
          await event.beforeScheduledStart?.("launched");
          expect(onSettled).not.toHaveBeenCalled();
          if (reason === "stop") {
            stopped = expectDefined(params.replyOperation, "event operation").abortByUser();
          } else {
            current = false;
          }
          expect.soft(() => event.onStarted("cli")).toThrow();
          expect.soft(onSettled).not.toHaveBeenCalled();
          event.onCliLaunch?.();
          event.onStarted("launched");
          throw new Error("operation stopped after dispatch");
        });
      const result = await runCronSessionTurn({
        ...TEST_SCHEDULED_TURN,
        assertCurrent,
        ...scope,
        cfg,
        job,
        text: request,
        abortSignal: signal,
        deliveryAttemptFence: null,
      });
      expect(execution).toHaveBeenCalledOnce();
      expect(stopped).toBe(reason === "stop");
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(true);
      expect(result).toMatchObject({ status: "error", executionStarted: true });
    }),
);

it("keeps a stopped event input in preparation through committed staging", ({
  signal,
  onTestFinished,
}) =>
  runEventFixture("session-event-staging-stop", onTestFinished, async (state) => {
    await configureEventState(state);
    const scope = { agentId: "main", sessionKey: "agent:main:event-staging-stop" };
    const sessionId = "event-staging-stop";
    await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
    const expectedTarget = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
    const storePath = expectDefined(expectedTarget.storePath, "event store");
    const target = captureSessionTarget({
      ...scope,
      storeScope: storePath,
      incarnation: sessionId,
    });
    const rows = () => listSessionPendingInputs({ ...scope, sessionId, storePath });
    const committed = createTestCheckpoint();
    const release = createDeferred();
    const stage = eventContext.stageSessionEventInput;
    using stageSpy = vi.spyOn(eventContext, "stageSessionEventInput");
    stageSpy.mockImplementationOnce(async (recorder, ...args) => {
      await stage(recorder, ...args);
      committed.resolve();
      await release.promise;
    });
    const active = createReplyOperation({ ...scope, sessionId, target, resetTriggered: false });
    const receipt = enqueueSessionEventForHost("Stop during staging", {
      ...scope,
      expectedTarget,
      source: "restart",
      deliver: false,
      abortSignal: signal,
    });
    let sourceSettlement: Promise<void> | undefined;
    try {
      await committed.waitBefore(receipt.settled, "input never staged", signal);
      const { queuedInputs } = captureSessionControllerStop({ targets: [target] });
      const input = expectDefined(queuedInputs[0], "preparing event source");
      sourceSettlement = input.settlement.promise;
      const stop = createAgentRunDirectAbortError("user-stop");
      expect(abortSessionControllerInput(input, stop)).toBe(true);
      await withinTest(receipt.settled, signal);
      expect(await rows()).toMatchObject({ items: [{ state: "queued" }] });
      release.resolve();
      await withinTest(sourceSettlement, signal);
      expect(await rows()).toMatchObject({
        items: [{ state: "cancelled", endCause: "user-stop" }],
      });
    } finally {
      release.resolve();
      active.complete();
      await Promise.allSettled([receipt.settled, sourceSettlement, active.ownerSettlement]);
    }
  }));

it.for(["compaction", "two owners", "replacement"] as const)(
  "admits a queued automation only after an owned rotation: %s",
  async (change, { signal }) => {
    await withOpenClawTestState(
      { label: "queued-automation-rotation", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const scope = { agentId: "main", sessionKey: "agent:main:queued-automation" };
        const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
        const sessionId = "original";
        await replaceSessionEntry(scope, { sessionId, updatedAt: Date.now() });
        const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
        const storePath = expectDefined(target.storePath, "session store");
        const admitted = await admitReplyTurn({
          ...scope,
          sessionId,
          storePath,
          kind: "visible",
          resetTriggered: false,
        });
        if (admitted.status !== "owned") {
          throw new Error("Foreground turn was not admitted");
        }
        const active = admitted.operation;
        const compact = async (owner: typeof active, next: string) => {
          const current = expectDefined(await readSessionEntryInWorker(scope), "current session");
          const accepted = await runWithReplyOperationLifecycleAdmission(owner, () =>
            acceptCompactionSuccessor({
              config: cfg,
              currentTarget: { ...scope, storePath, sessionId: owner.sessionId },
              expectedEntry: {
                sessionId: current.sessionId,
                lifecycleRevision: current.lifecycleRevision,
                activeWriterRunId: current.activeWriterRunId,
              },
              assertActive: () => owner.abortSignal.throwIfAborted(),
              result: {
                ok: true,
                compacted: true,
                result: {
                  summary: "Earlier conversation",
                  tokensBefore: 4097,
                  tokensAfter: 3000,
                  sessionTarget: { sessionId: next },
                },
              },
            }),
          );
          const transition = expectDefined(accepted.admissionTransition, "compaction transition");
          await acknowledgeReplySessionTransition(owner, transition);
          owner.updateSessionId(accepted.sessionId);
          return { accepted, transition };
        };
        const text = "Send the weekly digest";
        const earlier = "Prepare the report";
        model.mockReset().mockImplementation(async (params: RunEmbeddedAgentInternalParams) => {
          await admitModelTurn(params);
          if (change === "two owners" && params.sessionId === "successor") {
            const { accepted, transition } = await compact(
              expectDefined(params.replyOperation, "queued owner"),
              "latest",
            );
            params.onCompactionAccounting?.({
              kind: "durable",
              count: 1,
              previousSessionId: params.sessionId,
              hostCompactionCommitted: true,
              admissionTransitions: [transition],
              target: {
                ...scope,
                storePath,
                sessionId: accepted.sessionId,
                lifecycleRevision: accepted.entry.lifecycleRevision,
                activeWriterRunId: accepted.entry.activeWriterRunId,
              },
            });
          }
          return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
        });
        const pending: ReturnType<typeof runCronSessionTurn>[] = [];
        const queue = async (message: string) => {
          const queued = createTestCheckpoint();
          const scheduled = createScheduledGatewayRunner()(() =>
            runCronSessionTurn({
              ...TEST_SCHEDULED_TURN,
              ...scope,
              cfg,
              text: message,
              abortSignal: signal,
              deliveryAttemptFence: null,
              job: makeCronJob({
                id: message === text ? "digest" : "prepare",
                agentId: scope.agentId,
                sessionTarget: `session:${scope.sessionKey}`,
                payload: { kind: "agentTurn", message },
                delivery: { mode: "none" },
              }),
              onLaneWait: (info) => {
                if (info?.waiting) {
                  queued.resolve();
                }
              },
            }),
          );
          pending.push(scheduled);
          await queued.waitBefore(scheduled, "automation never queued", signal);
        };
        try {
          if (change === "two owners") {
            await queue(earlier);
          }
          await queue(text);
          expect(model).not.toHaveBeenCalled();
          if (change === "replacement") {
            await replaceSessionEntry(scope, { sessionId: "successor", updatedAt: Date.now() });
          } else {
            await compact(active, "successor");
          }
          expect((await readSessionEntryInWorker(scope))?.sessionId).toBe("successor");
          active.complete();
          const results = await withinTest(Promise.all(pending), signal);
          if (change === "replacement") {
            expect(results[0]?.executionStarted).toBe(false);
            expect(model).not.toHaveBeenCalled();
            return;
          }
          for (const result of results) {
            expect(result).toMatchObject({ status: "ok", executionStarted: true });
          }
          const calls = model.mock.calls.map(([params]) => [params.sessionId, params.prompt]);
          expect(calls).toEqual(
            change === "two owners"
              ? [
                  ["successor", expect.stringContaining(earlier)],
                  ["latest", expect.stringContaining(text)],
                ]
              : [["successor", expect.stringContaining(text)]],
          );
        } finally {
          if (!active.result) {
            active.complete();
          }
          await Promise.allSettled([...pending, active.ownerSettlement]);
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

it.for(["resume", "cancel"] as const)(
  "lets a conversational turn pass a parked automation before %s",
  async (action, { signal }) => {
    await withOpenClawTestState(
      { label: "session-event-provider-wait", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const scope = { agentId: "main", sessionKey: "agent:main:provider-wait" };
        const stopWaiting = new AbortController();
        const parked = createTestCheckpoint();
        const release = createDeferred();
        let allowed = false;
        const prompts: string[] = [];
        model.mockReset().mockImplementation(async (params) => {
          prompts.push(params.prompt);
          await admitModelTurn(params);
          return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
        });
        const scheduledText = "Run the scheduled report on the selected provider";
        const job: CronStoredJob = makeCronJob({
          sessionTarget: `session:${scope.sessionKey}`,
          agentId: scope.agentId,
        });
        let scheduled: ReturnType<typeof runCronSessionTurn> | undefined;
        try {
          const config = completionConfig(state.workspaceDir);
          await configureEventState(state, config);
          await replaceSessionEntry(scope, {
            sessionId: "provider-wait",
            lifecycleRevision: "original",
            permissionMode: "full",
            updatedAt: Date.now(),
          });
          const runScheduled = createScheduledGatewayRunner();
          scheduled = runScheduled(() =>
            runCronSessionTurn({
              ...TEST_SCHEDULED_TURN,
              ...scope,
              cfg: config,
              job,
              text: scheduledText,
              deliveryAttemptFence: null,
              abortSignal: AbortSignal.any([signal, stopWaiting.signal]),
              providerRunSlot: {
                tryStart: () => allowed,
                wait: async (provider, parkedSignal) => {
                  expect(provider).toBe("mock-openai");
                  parked.resolve();
                  await withinTest(release.promise, parkedSignal);
                },
              },
            }),
          );
          await parked.waitBefore(scheduled, "automation never parked", signal);
          expect(peekDeliverableSystemEventEntries(scope.sessionKey)).toEqual([]);
          const other = enqueueSessionEventForHost("Unrelated conversation turn", {
            ...scope,
            source: "task",
            expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
            abortSignal: signal,
            deliver: false,
          });
          await expect(withinTest(other.settled, signal)).resolves.toMatchObject({
            status: "completed",
          });
          expect(prompts).toHaveLength(1);
          expect(prompts[0]).not.toContain(scheduledText);
          if (action === "cancel") {
            stopWaiting.abort();
            await expect(withinTest(scheduled, signal)).resolves.toMatchObject({
              status: "error",
              executionStarted: false,
            });
            expect(prompts).toHaveLength(1);
            expect(peekSystemEventEntries(scope.sessionKey)).toEqual([]);
          } else {
            allowed = true;
            release.resolve();
            await expect(withinTest(scheduled, signal)).resolves.toMatchObject({
              status: "ok",
              executionStarted: true,
            });
            expect(prompts).toHaveLength(2);
            expect(prompts[1]).toContain(scheduledText);
          }
        } finally {
          allowed = true;
          release.resolve();
          await scheduled?.catch(() => {});
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

it.for([
  { result: "progress" },
  { result: "no_change" },
  { result: "failed" },
  { result: "steered-failure" },
  { result: "answered-steer-failure" },
  { result: "wake-failure" },
  { result: "tool-warning" },
  { result: "thrown" },
  { result: "refused" },
  { result: "progress", notification: "none" },
  { result: "progress", notification: "stale" },
  { result: "progress", notification: "late-one-shot" },
  { result: "progress", notification: "conversation" },
  { result: "no_change", notification: "conversation" },
  { result: "progress", notification: "unavailable" },
  { result: "progress", notification: "native-only" },
  { result: "progress", notification: "conversation", alias: "main-key" },
  { result: "progress", notification: "conversation", alias: "agent" },
  { result: "progress", notification: "conversation", alias: "global-main" },
  { result: "progress", notification: "other-conversation" },
  { result: "progress", labelResults: true },
  { result: "progress", notification: "other-conversation", labelResults: true },
  { result: "progress", messageTool: true },
  { result: "progress", messageTool: "mirror" },
] as const)(
  "settles automation $result ($notification/$messageTool/$alias/$labelResults) through its shared session owner",
  async (scenario, { signal }) => {
    const progress = scenario.result === "progress";
    const wake = scenario.result === "wake-failure";
    const steered =
      scenario.result === "steered-failure" || scenario.result === "answered-steer-failure";
    const failed = scenario.result === "failed" || scenario.result === "thrown" || steered;
    const notification = "notification" in scenario ? scenario.notification : undefined;
    const nativeOnly = notification === "native-only";
    const otherConversation = notification === "other-conversation";
    const conversationOnly = notification === "conversation" || nativeOnly || otherConversation;
    const notificationDisabled = notification === "none";
    const unavailable = notification === "unavailable";
    const stale = notification === "stale";
    const lateOneShot = notification === "late-one-shot";
    const deliveryFails = stale || unavailable || nativeOnly;
    const alias = "alias" in scenario ? scenario.alias : undefined;
    const globalScope = alias === "global-main";
    const labelResults = "labelResults" in scenario && scenario.labelResults;
    const result = progress ? { outcome: "progress", summary } : { outcome: "no_change" };
    await withOpenClawTestState(
      { label: "automation-shared-result", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const cfg = completionConfig(state.workspaceDir);
        if (labelResults) {
          cfg.cron = { ...cfg.cron, labelResults };
        }
        if (globalScope) {
          cfg.session = { scope: "global" };
        } else if (alias === "main-key") {
          cfg.session = { mainKey: "primary" };
        } else if (alias === "agent") {
          cfg.agents = {
            ...cfg.agents,
            entries: { ...cfg.agents?.entries, ops: { workspace: state.workspaceDir } },
          };
        }
        await configureEventState(state, cfg);
        const registry = captureActivePluginRegistrySnapshot();
        const current = expectDefined(registry.activeRegistry, "active plugin registry");
        const sendText = vi
          .fn<NonNullable<ChannelOutboundAdapter["sendText"]>>()
          .mockResolvedValue({
            channel: "telegram",
            messageId: "automation-result-message",
          });
        const channels = createTestRegistry([
          {
            pluginId: "telegram",
            source: "test",
            plugin: {
              ...createChannelTestPluginBase({ id: "telegram" }),
              messaging: {
                normalizeTarget: (raw) => raw,
                targetResolver: { looksLikeId: (raw) => raw === "-100001" },
              },
              outbound: { deliveryMode: "direct", sendText },
            } satisfies ChannelPlugin,
          },
        ]);
        setActivePluginRegistry({
          ...current,
          channels: [
            ...current.channels.filter((entry) => entry.plugin.id !== "telegram"),
            ...(alias ? [] : channels.channels),
          ],
          channelSetups: [
            ...current.channelSetups.filter((entry) => entry.plugin.id !== "telegram"),
            ...(alias ? [] : channels.channelSetups),
          ],
        });
        const scope = {
          agentId: alias === "agent" ? "ops" : "main",
          sessionKey: globalScope
            ? "global"
            : alias === "agent"
              ? "agent:ops:main"
              : alias === "main-key"
                ? "agent:main:primary"
                : "agent:main:automation-result",
        };
        if (stale || lateOneShot) {
          scope.sessionKey = "agent:main:main";
        }
        const sessionId = "automation-result-session";
        const route = { channel: "telegram", to: "-100001", accountId: "default" };
        await replaceSessionEntry(scope, {
          sessionId,
          lifecycleRevision: "original",
          permissionMode: "full",
          delivery: normalizeSessionDeliveryState({
            context: conversationOnly ? { channel: "webchat" } : route,
          }),
          updatedAt: Date.now(),
        });
        const source = otherConversation
          ? {
              agentId: "main",
              sessionKey: "agent:main:other",
              sessionId: "other-session",
              lifecycleRevision: "original",
            }
          : { ...scope, sessionId, lifecycleRevision: "original" };
        if (otherConversation) {
          await replaceSessionEntry(source, {
            sessionId: source.sessionId,
            lifecycleRevision: source.lifecycleRevision,
            updatedAt: Date.now(),
            delivery: normalizeSessionDeliveryState({ context: { channel: "webchat" } }),
          });
        }
        const job = {
          ...makeCronJob({
            id: "shared-result-job",
            agentId: scope.agentId,
            sessionTarget:
              alias === "agent"
                ? "session:agent:main:main"
                : alias === "main-key" || alias === "global-main"
                  ? "session:main"
                  : `session:${scope.sessionKey}`,
            delivery: notificationDisabled
              ? { mode: "none" }
              : {
                  mode: "announce",
                  ...(conversationOnly
                    ? {}
                    : unavailable
                      ? { channel: "missing-channel", to: "recipient" }
                      : route),
                },
            payload: {
              kind: "agentTurn",
              message: request,
              includeReasoning: true,
            },
          }),
          sourceConversation: alias ? undefined : source,
        };
        if (stale || lateOneShot) {
          const started = Date.now();
          const due = started - 4 * 60 * 60_000;
          job.sessionTarget = "main";
          job.schedule = lateOneShot
            ? { kind: "at", at: new Date(due).toISOString() }
            : { kind: "every", everyMs: 24 * 60 * 60_000, anchorMs: due };
          job.state = { runningAtMs: started, nextRunAtMs: due };
        }
        if (failed) {
          job.failureAlert = false;
        }
        let automationRunId: string | undefined;
        let modelAt = 0;
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          modelAt = Date.now();
          automationRunId = expectDefined(params.runId, "automation run id");
          await params.onBlockReply?.({
            text: "Unsettled reasoning must stay private.",
            isReasoning: true,
          });
          if (!wake) {
            const tool = createCronTool({
              config: params.config,
              runId: automationRunId,
              agentId: params.agentId,
              agentSessionKey: params.sessionKey,
              selfRemoveOnlyJobId: job.id,
            });
            await tool.execute("result", {
              action: "record_result",
              ...result,
            });
          }
          const finalPayload = nativeOnly
            ? {
                channelData: {
                  discord: {
                    embeds: [{ title: "Report ready", description: "Native report body" }],
                  },
                },
              }
            : { text: summary };
          if ("messageTool" in scenario && scenario.messageTool === "mirror") {
            setReplyPayloadMetadata(finalPayload, {
              sourceReplyTranscriptMirror: {
                ...scope,
                text: finalPayload.text,
                idempotencyKey: `source-result:${automationRunId}`,
              },
            });
          }
          if (scenario.result === "tool-warning") {
            return {
              payloads: [
                setReplyPayloadMetadata(
                  { text: toolWarning, isError: true },
                  { toolErrorWarning: { toolName: "exec" } },
                ),
              ],
              meta: { durationMs: 1, terminalReply: { disposition: "silent" } },
            };
          }
          if (scenario.result === "thrown") {
            throw new Error(failure);
          }
          if (steered) {
            const operation = expectDefined(params.replyOperation, "cron operation");
            noteReplyOperationSteeredUserInput(operation);
            if (scenario.result === "answered-steer-failure") {
              operation.markSourceReplyDelivered();
            }
          }
          if (failed || wake) {
            return {
              payloads: [
                {
                  text: failure,
                  isError: true,
                  failure: { provider: "test", failoverReason: "rate_limit" },
                },
              ],
              meta: { durationMs: 1, error: { kind: "retry_limit", message: failure } },
            };
          }
          return {
            payloads: [{ text: "Reasoning for the report.", isReasoning: true }, finalPayload],
            meta: { durationMs: 1 },
            ...("messageTool" in scenario
              ? {
                  didSendViaMessagingTool: true,
                  messagingToolSentTargets: [{ tool: "message", provider: "telegram", ...route }],
                }
              : {}),
          };
        });
        try {
          if (wake) {
            const receipt = enqueueSessionEventForHost(request, {
              ...scope,
              source: "cron",
              deliveryContext: route,
              replyExpectation: "allow-silence",
              abortSignal: signal,
            });
            const outcome = await withinTest(receipt.settled, signal);
            expect(outcome.status).toBe("failed");
            expect(sendText.mock.calls.map(([sent]) => sent.text)).toEqual([
              expect.stringContaining("rate limiting"),
            ]);
            return;
          }
          if (scenario.result === "refused") {
            job.failureAlert = false;
            const build = eventContext.buildSessionEventContext;
            using context = vi.spyOn(eventContext, "buildSessionEventContext");
            context.mockImplementationOnce((params) => {
              const ctx = build(params);
              bindRequesterProfile(ctx, {
                id: "member-profile",
                displayName: null,
                operatorAuthority: { state: "denied", refusal: "role-denies" },
                isCurrent: () => true,
              });
              return ctx;
            });
            const refused = await runScheduledEvent(state, signal, job, request);
            expect(model).not.toHaveBeenCalled();
            expect(sendText).not.toHaveBeenCalled();
            expect(refused).toMatchObject({
              status: "error",
              delivered: false,
              deliveryAttempted: false,
            });
            return;
          }
          const outcome = await runScheduledEvent(state, signal, job, request);
          expect(outcome, outcome.error).toMatchObject({
            status: failed ? "error" : "ok",
            executionStarted: true,
            ...(failed ? { error: expect.stringContaining(failure) } : {}),
          });
          expect(outcome.result).toEqual(result);
          const settled = expectDefined(
            await readSessionEntryInWorker(scope),
            "settled shared session",
          );
          expect(settled.sessionId).toBe(sessionId);
          expect(settled.pendingFinalDelivery).toBeUndefined();
          expect(
            peekSystemEventEntries(resolveSystemEventQueueKey(scope.sessionKey, scope.agentId)),
          ).toEqual([]);
          const messages = (await loadTranscriptEvents({ ...scope, sessionId })).map(
            readTranscriptEventMessage,
          );
          const facts = messages.filter(
            (message) =>
              message?.model === "automation-result" ||
              message?.idempotencyKey === `source-result:${automationRunId}`,
          );
          const transcriptText =
            scenario.result === "tool-warning"
              ? toolWarning
              : progress && !nativeOnly
                ? summary
                : undefined;
          expect(facts.map((fact) => fact?.content)).toEqual(
            transcriptText ? [[{ type: "text", text: transcriptText }]] : [],
          );
          if (notificationDisabled) {
            const automation = asOptionalRecord(facts[0]?.openclawAutomation);
            const turn = asOptionalRecord(automation?.turn);
            expect(automation?.jobId).toBe(job.id);
            expect(turn?.startedAtMs).toBeLessThanOrEqual(modelAt);
            expect(turn?.endedAtMs).toBeGreaterThanOrEqual(modelAt);
          }
          if (progress) {
            expect(outcome).toMatchObject({
              summary,
              delivered: !notificationDisabled && !deliveryFails,
            });
            if (stale) {
              expect(outcome.deliveryError).toContain("started 240m late");
            } else {
              expect(Boolean(outcome.deliveryError)).toBe(unavailable);
            }
            expect(
              resolveAdmittedCronCompletionStatus(
                job,
                "ok",
                notificationDisabled
                  ? "not-requested"
                  : outcome.delivered
                    ? "delivered"
                    : "not-delivered",
                outcome.deliverySuppressionReason,
              ),
            ).toBe(deliveryFails ? "failed" : "succeeded");
            if (conversationOnly && !nativeOnly) {
              expect(outcome.delivery).toMatchObject({ fallbackUsed: true, delivered: true });
              expect(outcome.delivery?.messageToolSentTo).toBeUndefined();
            }
            if (otherConversation) {
              const delivered = (await loadTranscriptEvents(source)).map(
                readTranscriptEventMessage,
              );
              const content = JSON.stringify(delivered.map((message) => message?.content));
              expect(content).toContain(summary);
              if (labelResults) {
                expect(content).toContain(`[${job.name}]`);
              } else {
                expect(content).not.toContain(`[${job.name}]`);
              }
            }
            expect(sendText.mock.calls.map(([sent]) => sent.text)).toEqual(
              ("notification" in scenario && !lateOneShot) || "messageTool" in scenario
                ? []
                : [`${labelResults ? `[${job.name}]\n` : ""}Reasoning for the report.`, summary],
            );
          } else if (scenario.result === "no_change") {
            expect(outcome).toMatchObject({
              delivered: false,
              deliveryAttempted: false,
              summary: undefined,
            });
            expect(sendText).not.toHaveBeenCalled();
            expect(
              resolveAdmittedCronCompletionStatus(
                job,
                "ok",
                "not-delivered",
                outcome.deliverySuppressionReason,
              ),
            ).toBe("succeeded");
          } else if (scenario.result === "tool-warning") {
            expect(sendText.mock.calls.map(([sent]) => sent.text)).toEqual([toolWarning]);
          } else if (scenario.result === "steered-failure") {
            expect(sendText.mock.calls.map(([sent]) => sent.text)).toEqual([
              expect.stringContaining("rate limiting"),
            ]);
          } else {
            expect(sendText).not.toHaveBeenCalled();
            expect(outcome).toMatchObject({ delivered: false, deliveryAttempted: false });
            if (scenario.result === "failed") {
              expect(outcome.summary).toEqual(expect.any(String));
            }
          }
        } finally {
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
          restoreActivePluginRegistrySnapshot(registry);
        }
      },
    );
  },
);

const joined = { text: "Joined answer", quiet: true, meta: { durationMs: 1 } };
it.for<{
  label: string;
  text?: string;
  quiet?: boolean;
  reported?: boolean;
  late?: boolean;
  own?: boolean;
  rejected?: Error;
  noId?: boolean;
  report?: "confirmed" | "unconfirmed" | "rejected" | "both rejected" | "withheld" | "reasoning";
  thinking?: boolean;
  joinedThinking?: boolean;
  waits?: boolean;
  alone?: boolean;
  meta: Awaited<ReturnType<typeof runEmbeddedAgent>>["meta"];
  sent: string[];
}>([
  { label: "announces a conflict notice", meta: { durationMs: 1 }, sent: ["Workspace conflict"] },
  {
    label: "keeps deliberate silence over a conflict notice",
    meta: { durationMs: 1, terminalReply: { disposition: "silent" as const } },
    sent: [],
  },
  { ...joined, label: "answers a person who joined a quiet job", sent: ["Joined answer"] },
  {
    ...joined,
    label: "answers a person who joined after the report was sent",
    reported: true,
    sent: ["Joined answer"],
  },
  {
    ...joined,
    label: "answers a person who joined a job that started hours late",
    late: true,
    sent: ["Joined answer"],
  },
  {
    ...joined,
    label: "keeps the job's own text back from everyone who joined",
    own: true,
    sent: ["First answer", "Joined answer"],
  },
  {
    ...joined,
    label: "keeps the job's own text back in a job that started hours late",
    late: true,
    own: true,
    sent: ["First answer", "Joined answer"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "records a confirmed report as delivered when the joined answer has no message id",
    report: "confirmed",
    sent: ["Daily report", "Joined answer"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "records a rejected report as not delivered when the joined answer arrives",
    report: "rejected",
    sent: ["Daily report", "Joined answer"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "keeps the report's own failure reason when the joined answer fails too",
    report: "both rejected",
    sent: ["Daily report", "Joined answer"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "records a report held back as late as not delivered when the answer has no message id",
    late: true,
    report: "withheld",
    sent: ["Joined answer"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "records a rejected report as not delivered when only the job's reasoning arrived",
    thinking: true,
    report: "both rejected",
    sent: ["Checking the numbers", "Daily report", "Joined answer"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "sends the job's reasoning but not the reasoning of a joined answer",
    thinking: true,
    joinedThinking: true,
    report: "confirmed",
    sent: ["Checking the numbers", "Daily report", "Joined answer"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "keeps a joined answer free of reasoning when the job waited for its turn",
    thinking: true,
    joinedThinking: true,
    waits: true,
    report: "confirmed",
    sent: ["Checking the numbers", "Daily report", "Joined answer"],
  },
  {
    text: "Daily report",
    meta: { durationMs: 1 },
    label:
      "records a rejected report as not delivered when its reasoning arrived and nobody joined",
    thinking: true,
    alone: true,
    report: "both rejected",
    sent: ["Checking the numbers", "Daily report"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "keeps the joined answer's failure out of an unconfirmed report's record",
    report: "unconfirmed",
    sent: ["Daily report", "Joined answer"],
  },
  {
    text: "Joined answer",
    meta: { durationMs: 1 },
    label: "records a confirmed answer as delivered when only the job's reasoning was rejected",
    report: "reasoning",
    sent: ["Daily report", "Joined answer"],
  },
  {
    ...joined,
    label: "keeps a quiet job done when the chat rejects the joined person's answer",
    rejected: new PlatformMessageNotDispatchedError("chat rejected it", { cause: undefined }),
    sent: ["Joined answer"],
  },
  {
    ...joined,
    label: "keeps a quiet job done when the chat returns no message id for the joined answer",
    noId: true,
    sent: ["Joined answer"],
  },
])(
  "$label",
  (
    {
      text,
      quiet,
      reported,
      late,
      own,
      rejected,
      noId,
      report,
      thinking,
      joinedThinking,
      waits,
      alone,
      meta,
      sent,
    },
    { signal },
  ) =>
    withOpenClawTestState(
      { label: "automation-notice-only", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const { scope, sessionId } = await prepareAutomationSession(state, "notice-only");
        const { sendText, restore } = useTelegram();
        if (rejected) {
          sendText.mockRejectedValue(rejected);
        }
        if (noId) {
          sendText.mockResolvedValue({ channel: "telegram", messageId: "" });
        }
        if (report) {
          sendText.mockImplementation(async ({ text: line }) => {
            if (line.includes("Checking the numbers")) {
              return { channel: "telegram", messageId: "thinking-1" };
            }
            const isReport = line.includes("Daily report");
            const accepted = report === "confirmed" || report === "unconfirmed";
            if (isReport ? !accepted : report === "both rejected" || report === "unconfirmed") {
              throw new PlatformMessageNotDispatchedError(
                isReport ? "report rejected" : "answer rejected",
                { cause: undefined },
              );
            }
            const confirmed = isReport
              ? report === "confirmed"
              : report === "rejected" || report === "reasoning";
            const messageId = confirmed ? "sent-1" : "";
            return { channel: "telegram", messageId };
          });
        }
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          expect(params.reasoningLevel).toBe(thinking || report === "reasoning" ? "on" : "off");
          const route = { provider: "telegram", to: "-100001", accountId: "default" };
          const operation = expectDefined(params.replyOperation, "job operation");
          if (reported) {
            noteReplyOperationSourceReply(operation);
          }
          if (quiet || (report && !alone)) {
            noteReplyOperationJoinedChannelInput(operation);
          }
          if (quiet) {
            const tool = createCronTool({
              config: params.config,
              runId: expectDefined(params.runId, "automation run id"),
              agentId: params.agentId,
              agentSessionKey: params.sessionKey,
              selfRemoveOnlyJobId: "notice-only-job",
            });
            await tool.execute("result", { action: "record_result", outcome: "no_change" });
            await tool.execute("next", { action: "next_check", in: "5m" });
          }
          return {
            payloads: [
              ...(own
                ? [
                    setReplyPayloadMetadata(
                      { text: "Nothing new here" },
                      { precedingInputAnswer: true, beforeFirstInput: true },
                    ),
                    setReplyPayloadMetadata(
                      { text: "First answer" },
                      { precedingInputAnswer: true },
                    ),
                  ]
                : []),
              ...(thinking
                ? [
                    setReplyPayloadMetadata(
                      { text: "Checking the numbers", isReasoning: true },
                      alone ? {} : { precedingInputAnswer: true, beforeFirstInput: true },
                    ),
                  ]
                : []),
              ...(report && !alone
                ? [
                    setReplyPayloadMetadata(
                      { text: "Daily report", isReasoning: report === "reasoning" },
                      { precedingInputAnswer: true, beforeFirstInput: true },
                    ),
                  ]
                : []),
              ...(joinedThinking ? [{ text: "Thinking it over", isReasoning: true }] : []),
              { text: text ?? "Workspace conflict" },
            ],
            meta,
            ...(reported
              ? {
                  didSendViaMessagingTool: true,
                  messagingToolSentTargets: [{ tool: "message", ...route }],
                }
              : {}),
          };
        });
        const job = makeCronJob({
          ...silentJob("notice-only-job", scope.sessionKey, request),
          pacing: { min: "1m" },
          delivery: { mode: "announce" as const, channel: "telegram", to: "-100001" },
          ...((thinking || report === "reasoning") && {
            payload: { kind: "agentTurn" as const, message: request, includeReasoning: true },
          }),
          ...(late && {
            schedule: { kind: "every" as const, everyMs: 3_600_000 },
            state: { nextRunAtMs: Date.now() - 4 * 3_600_000 },
          }),
        });
        try {
          const active = waits
            ? await admitReplyTurn({
                ...scope,
                sessionId,
                storePath: expectDefined(
                  (await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey))
                    .storePath,
                  "session store",
                ),
                kind: "visible",
                resetTriggered: false,
              })
            : undefined;
          const queued = createTestCheckpoint();
          const running = runScheduledEvent(state, signal, job, request, undefined, (info) => {
            if (info?.waiting) {
              queued.resolve();
            }
          });
          if (active) {
            if (active.status !== "owned") {
              throw new Error("Foreground turn was not admitted");
            }
            await queued.waitBefore(running, "job never waited", signal);
            expect(model).not.toHaveBeenCalled();
            active.operation.complete();
          }
          const outcome = await running;
          expect(outcome, outcome.error).toMatchObject({
            status: "ok",
            ...(quiet ? { nextCheck: { delayMs: 300_000 } } : {}),
          });
          expect(sendText.mock.calls.map(([call]) => call.text)).toEqual(
            sent.map((line) => expect.stringContaining(line)),
          );
          const saved = JSON.stringify(await loadTranscriptEvents({ ...scope, sessionId }));
          expect(saved.includes("Joined answer")).toBe(sent.includes("Joined answer"));
          expect(saved).not.toContain("Nothing new here");
          if (late) {
            expect(outcome).toMatchObject({
              delivered: false,
              deliveryError: expect.stringContaining("started 240m late"),
            });
          }
          if (thinking) {
            expect(outcome.summary).toContain("Daily report");
          }
          if (rejected || noId || report) {
            const delivery =
              outcome.deliveryState ??
              resolveDeliveryState({
                job,
                runStatus: outcome.status,
                delivered: outcome.delivered,
                error: outcome.deliveryError,
                deliverySuppressionReason: outcome.deliverySuppressionReason,
              });
            if (report === "unconfirmed") {
              expect(delivery.status).toBe("unknown");
              expect(outcome.deliveryError ?? "").not.toContain("answer rejected");
              return;
            }
            if (report) {
              const delivered = report === "confirmed" || report === "reasoning";
              expect(delivery.status).toBe(delivered ? "delivered" : "not-delivered");
              if (report === "both rejected") {
                expect(outcome.deliveryError).toContain("report rejected");
              }
              return;
            }
            expect(delivery.status).toBe(rejected ? "not-delivered" : "unknown");
            expect(
              resolveAdmittedCronCompletionStatus(
                job,
                outcome.status,
                delivery.status,
                delivery.deliverySuppressionReason,
              ),
            ).toBe("succeeded");
          }
        } finally {
          await restore();
        }
      },
    ),
);

it.for([
  { label: "a first try shows a revoked key", stored: true, hidden: undefined, sent: 1 },
  { label: "a later try shows a revoked key", stored: true, hidden: true as const, sent: 1 },
  { label: "an automation hides a revoked key", stored: undefined, hidden: true as const, sent: 0 },
  { label: "a blocked bot", stored: true, hidden: undefined, sent: 1, blocked: true },
])("$label", ({ stored, hidden, sent, blocked }, { signal }) =>
  withOpenClawTestState(
    { label: "result-error-notice", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const route = { channel: "telegram", to: "-100001", accountId: "default" };
      const { scope } = await prepareAutomationSession(state, "error-notice", {
        delivery: normalizeSessionDeliveryState({ context: route }),
      });
      const { sendText, restore } = useTelegram();
      if (blocked) {
        sendText.mockRejectedValue(new Error("Forbidden: bot was blocked by the user"));
      }
      model.mockReset().mockImplementation(async (params) => {
        await admitModelTurn(params);
        throw new FailoverError("401 Incorrect API key provided", {
          reason: blocked ? "format" : "auth_permanent",
          provider: "openai",
          model: "gpt-5.5",
          authMode: "api-key",
          status: blocked ? 400 : 401,
        });
      });
      try {
        const outcome = await enqueueSessionEventForHost("Exec completed: READY", {
          ...scope,
          ...(stored
            ? { source: "exec", execResultStored: true }
            : { source: "cron_failure_repair", replyExpectation: "optional" }),
          contextKey: "exec:error-notice",
          suppressErrorDelivery: hidden,
          deliveryContext: route,
          expectedTarget: await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey),
          abortSignal: signal,
        }).settled;
        expect(outcome.status).toBe("failed");
        expect(sendText).toHaveBeenCalledTimes(sent);
        if (blocked) {
          expect(outcome.deliveryError).toContain("bot was blocked by the user");
        } else {
          expect(outcome.errorReason).toBe("auth_permanent");
        }
      } finally {
        await restore();
      }
    },
  ),
);

function useTelegram() {
  const registry = captureActivePluginRegistrySnapshot();
  const current = expectDefined(registry.activeRegistry, "active plugin registry");
  const sendText = vi
    .fn<NonNullable<ChannelOutboundAdapter["sendText"]>>()
    .mockResolvedValue({ channel: "telegram", messageId: "notice" });
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({ id: "telegram" }),
    messaging: {
      normalizeTarget: (raw) => raw,
      targetResolver: { looksLikeId: (raw) => raw === "-100001" },
    },
    outbound: { deliveryMode: "direct", sendText },
  };
  const channels = createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]);
  setActivePluginRegistry({
    ...current,
    channels: channels.channels,
    channelSetups: channels.channelSetups,
  });
  const restore = async () => {
    await drainGlobalSingletonLifecycleState("restart");
    resetSystemEventsForTest();
    restoreActivePluginRegistrySnapshot(registry);
  };
  return { sendText, restore };
}

async function prepareAutomationSession(
  state: OpenClawTestState,
  name: string,
  entry: Partial<Parameters<typeof replaceSessionEntry>[1]> = {},
) {
  const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
  const scope = { agentId: "main", sessionKey: `agent:main:automation-${name}` };
  const sessionId = `automation-${name}-session`;
  await replaceSessionEntry(scope, {
    sessionId,
    updatedAt: Date.now(),
    permissionMode: "full",
    ...entry,
  });
  return { cfg, scope, sessionId };
}

function silentJob(id: string, sessionKey: string, message: string, startedAt?: number) {
  return makeCronJob({
    id,
    agentId: "main",
    sessionTarget: `session:${sessionKey}`,
    ...(startedAt === undefined
      ? {}
      : {
          schedule: { kind: "at" as const, at: new Date(startedAt).toISOString() },
          state: { nextRunAtMs: startedAt },
        }),
    delivery: { mode: "none" },
    payload: { kind: "agentTurn", message },
  });
}

it.for(["nested", "direct", "unrelated"] as const)(
  "records %s failure without expanding private causes or chat text",
  async (source, { signal }) => {
    await withOpenClawTestState(
      { label: "automation-account-refusal", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const { scope, sessionId } = await prepareAutomationSession(state, "account-refusal");
        const accountRefusal = new OperatorRefusalError("automation-account-missing", {
          action: "run this automation",
        });
        const refusal =
          source === "unrelated"
            ? new Error("Synthetic outer failure", {
                cause: new Error("Synthetic private nested detail"),
              })
            : source === "nested"
              ? new Error("Synthetic wrapper", { cause: accountRefusal })
              : accountRefusal;
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          throw refusal;
        });
        try {
          const text = "Supervise the synthetic work.";
          const job = silentJob("account-refusal-job", scope.sessionKey, text);
          const outcome = await runScheduledEvent(state, signal, job, text);
          expect(outcome.status).toBe("error");
          expect(outcome.error).toContain(
            source === "unrelated" ? refusal.message : accountRefusal.message,
          );
          expect(outcome.error).not.toContain("Synthetic private nested detail");
          if (source !== "unrelated") {
            expect(outcome.diagnostics?.summary).toContain(accountRefusal.message);
          }
          const transcript = JSON.stringify(
            (await loadTranscriptEvents({ ...scope, sessionId })).map(readTranscriptEventMessage),
          );
          expect(transcript).not.toContain(accountRefusal.message);
          expect(model).toHaveBeenCalledOnce();
        } finally {
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

it.for([
  "user",
  "caller",
  "auth-revoked",
  "restart",
  "superseded",
  "frozen-superseded",
  "timeout",
  "stalled",
] as const)(
  "preserves controller-owned %s through the scheduled event receipt",
  async (reason, { signal }) => {
    await withOpenClawTestState(
      { label: "automation-owned-stop", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const { scope } = await prepareAutomationSession(state, "owned-stop");
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          const owner = expectDefined(params.replyOperation, "scheduled reply owner");
          if (reason === "stalled") {
            owner.abortForStall();
            expect(owner.result).toMatchObject({ kind: "failed", code: "run_stalled" });
          } else if (reason === "superseded" || reason === "frozen-superseded") {
            if (reason === "frozen-superseded") {
              owner.freezeAbort();
            }
            owner.supersede();
            expect(owner.abortSignal.aborted).toBe(reason !== "frozen-superseded");
          } else if (reason === "user") {
            owner.abortByUser();
          } else if (reason === "auth-revoked") {
            owner.abort(createChatAbortSignalReason("auth-revoked", "rpc"));
          } else {
            owner.abort(
              reason === "timeout"
                ? new DOMException("deadline", "TimeoutError")
                : reason === "restart"
                  ? createAgentRunRestartAbortError()
                  : new DOMException("caller stopped", "AbortError"),
            );
            expect(owner.result).toMatchObject({ kind: "aborted" });
          }
          return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
        });
        const startedAt = Date.now();
        const text = "Wait for cancellation.";
        const job = silentJob("owned-stop-job", scope.sessionKey, text, startedAt);
        try {
          const outcome = await runScheduledEvent(state, signal, job, text);
          expect(outcome).toMatchObject({ status: "error", executionStarted: true });
          if (reason === "stalled") {
            expect(outcome.error).toContain("Reply operation stalled");
          }
          if (reason === "timeout" || reason === "stalled" || reason === "caller") {
            expect(outcome.errorClassification).toEqual({ kind: "reason", reason: "timeout" });
          } else if (reason === "auth-revoked") {
            expect(outcome.errorClassification).toEqual({
              kind: "reason",
              reason: "auth_permanent",
            });
          } else {
            expect(outcome.errorClassification).toEqual({ kind: "aborted" });
            expect(outcome.interruptedByRestart).toBe(reason === "restart");
          }
          expect(model).toHaveBeenCalledOnce();
          const cron = createCronRegressionState({
            storePath: state.statePath("cron", "jobs.json"),
            runIsolatedAgentJob: async () => ({ status: "ok" }),
          });
          const deferredNotifications: DeferredCronNotifications = [];
          const endedAt = Date.now();
          applyJobResult(
            cron,
            job,
            {
              ...outcome,
              startedAt,
              endedAt,
              errorReason: resolveCronRunErrorReason(
                outcome.error,
                outcome.provider,
                outcome.errorClassification,
              ),
            },
            { deferredNotifications },
          );
          const retry = ["timeout", "stalled", "caller", "restart"].includes(reason);
          expect(job.enabled).toBe(retry);
          if (retry) {
            expect(job.state.nextRunAtMs).toBe(endedAt + (reason === "restart" ? 2_000 : 30_000));
            expect(job.state.autoDisabled).toBeUndefined();
          }
          expect(deferredNotifications.map((notice) => notice.kind)).toEqual(
            reason === "auth-revoked" ? ["auto-disabled"] : [],
          );
        } finally {
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

it.for([
  ["restore", "worktree was removed and could not be restored."],
  ["requester", operatorRefusalText("requester-access-ended", "run this automation")],
  ["start", operatorRefusalText("requester-access-ended", "run this automation")],
] as const)(
  "reports a session automation's %s failure before it starts",
  async ([refusal, error], { signal }) => {
    await withOpenClawTestState(
      { label: "automation-removed-worktree", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const { scope } = await prepareAutomationSession(
          state,
          "removed-worktree",
          refusal === "start"
            ? {}
            : {
                spawnedCwd: path.join(state.workspaceDir, "removed-checkout"),
                worktree: {
                  id: "removed-worktree",
                  branch: "removed",
                  repoRoot: state.workspaceDir,
                },
              },
        );
        model.mockReset();
        const startedAt = Date.now();
        const text = "Check the checkout.";
        const job = silentJob("removed-worktree-job", scope.sessionKey, text, startedAt);
        try {
          const outcome = await runScheduledEvent(
            state,
            signal,
            job,
            text,
            refusal === "restore" ? undefined : unadmittedScheduledOccurrence(error),
          );
          expect(outcome).toMatchObject({
            status: "error",
            error: expect.stringContaining(error),
            executionStarted: false,
          });
          expect(readOperatorRefusalCause(outcome.error)).toBe(
            refusal === "restore" ? undefined : "requester-access-ended",
          );
          expect(model).not.toHaveBeenCalled();
        } finally {
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

function workspaceDisconnect(nodeCommandDispatched?: boolean) {
  return new WorkspaceAccessUnavailableError("Remote workspace skill discovery failed", {
    cause: new GatewayClientRequestError({
      code: "UNAVAILABLE",
      message: "node not connected",
      details: {
        code: "NOT_CONNECTED",
        nodeError: { code: "NOT_CONNECTED", message: "node not connected" },
        ...(nodeCommandDispatched === undefined ? {} : { nodeCommandDispatched }),
      },
    }),
  });
}

async function runRestartEvent(
  label: string,
  signal: AbortSignal,
  node: (attempt: number) => void,
) {
  return await withOpenClawTestState({ label, env: { OPENCLAW_TEST_FAST: "0" } }, async (state) => {
    await configureEventState(state, completionConfig(state.workspaceDir));
    const target = { agentId: "main", sessionKey: `agent:main:dashboard:${label}` };
    await replaceSessionEntry(target, {
      sessionId: label,
      lifecycleRevision: "original",
      permissionMode: "full",
      updatedAt: Date.now(),
    });
    const discover = sessionUpdates.ensureSkillSnapshot;
    using skills = vi
      .spyOn(sessionUpdates, "ensureSkillSnapshot")
      .mockImplementation(async (params) => {
        node(skills.mock.calls.length);
        return await discover(params);
      });
    model.mockReset().mockImplementation(async (params) => {
      await startEmbeddedTurn(params, "restart turn");
      return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
    });
    try {
      const receipt = enqueueSessionEventForHost("Resume required work", {
        ...target,
        source: "restart",
        expectedTarget: await captureSessionEventTargetForHost(target.agentId, target.sessionKey),
        abortSignal: signal,
        deliver: false,
      });
      const [outcome, accepted] = await withinTest(
        Promise.all([receipt.settled, receipt.accepted]),
        signal,
      );
      const discoveries = skills.mock.calls.length;
      return { outcome, accepted, discoveries, runs: model.mock.calls.length };
    } finally {
      await drainGlobalSingletonLifecycleState("restart");
      resetSystemEventsForTest();
    }
  });
}

it("retries an undispatched restart input until its workspace node reconnects", async ({
  signal,
}) => {
  const result = await runRestartEvent("workspace-reconnect", signal, (attempt) => {
    if (attempt === 1) {
      throw workspaceDisconnect(false);
    }
  });
  expect(result.outcome, result.outcome.error).toMatchObject({
    status: "completed",
    executionStarted: true,
  });
  expect(result.accepted).toEqual({ ok: true });
  expect(result).toMatchObject({ discoveries: 2, runs: 1 });
});

it.for([
  { case: "dispatched", nodeCommandDispatched: true },
  { case: "ambiguous", nodeCommandDispatched: undefined },
])(
  "keeps a $case workspace disconnect terminal",
  async ({ case: label, nodeCommandDispatched }, { signal }) => {
    const result = await runRestartEvent(`workspace-${label}`, signal, () => {
      throw workspaceDisconnect(nodeCommandDispatched);
    });
    expect(result.outcome).toMatchObject({ status: "failed", executionStarted: false });
    expect(result.accepted).toMatchObject({ ok: false });
    expect(result).toMatchObject({ discoveries: 1, runs: 0 });
  },
);

it("stops retrying an undispatched restart input after the reconnect window", async ({
  signal,
}) => {
  const now = Date.now.bind(Date);
  let skewMs = 0;
  using clock = vi.spyOn(Date, "now").mockImplementation(() => now() + skewMs);
  const result = await runRestartEvent("workspace-deadline", signal, (attempt) => {
    skewMs += attempt === 1 ? 30_000 : 31_000;
    throw workspaceDisconnect(false);
  });
  expect(result.outcome).toMatchObject({ status: "failed", executionStarted: false });
  expect(result.outcome.error).toContain("Remote workspace skill discovery failed");
  expect(result).toMatchObject({ discoveries: 2, runs: 0 });
  expect(clock).toHaveBeenCalled();
});
