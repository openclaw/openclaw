import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import {
  createCronRegressionState,
  noopLogger,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { runAutomaticMemoryImport } from "../../agents/automatic-memory-import.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { acceptCompactionSuccessor } from "../../agents/embedded-agent-runner/compaction-successor.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import type { MemoryScribeSelection } from "../../agents/knowledge-scribe-scope.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../../agents/run-termination.js";
import { guardSessionManager } from "../../agents/session-tool-result-guard-wrapper.js";
import { SessionManager } from "../../agents/sessions/index.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../../agents/test-helpers/agent-tool-stubs.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import { WorkspaceAccessUnavailableError } from "../../agents/workspace-access.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/outbound.types.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-writable.js";
import { listSessionPendingInputs } from "../../config/sessions/session-pending-input-history.js";
import { createLiveRestartResumeMarker } from "../../config/sessions/session-restart-resume-scope.js";
import { resolveAdmittedCronCompletionStatus } from "../../cron/completion-status.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { memberSourceCase } from "../../cron/isolated-agent/run.invalid-source.test-support.js";
import { resolveCronRunErrorReason } from "../../cron/run-error-reason.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import { CronService } from "../../cron/service.js";
import { writeCronStoreSnapshot } from "../../cron/service.test-harness.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import type { DeferredCronNotifications } from "../../cron/service/state.js";
import { applyJobResult } from "../../cron/service/timer-outcomes.js";
import { runCronSessionTurn } from "../../cron/session-run.js";
import type { CronStoredJob } from "../../cron/types.js";
import { createChatAbortSignalReason } from "../../gateway/chat-abort.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
} from "../../gateway/openclaw-id/tunnel-principal.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { captureChatRunRecoveryStart } from "../../gateway/operator-run-recovery-source.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "../../gateway/operator-run-recovery.test-support.js";
import { createScheduledGatewayRunner } from "../../gateway/scheduled-run-gateway-context.js";
import { createDirectChatContext } from "../../gateway/server-chat.agent-events.test-helpers.js";
import { runGatewayCronSessionEvent } from "../../gateway/server-cron-event-dispatch.js";
import { createGatewayCronTargetResolver } from "../../gateway/server-cron-targets.js";
import {
  expectHistorySuccess,
  requestHistory,
} from "../../gateway/server-methods/chat-history-fixtures.test-support.js";
import { initializeSessionReadContext } from "../../gateway/server-methods/sessions-read-cache.test-support.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "../../gateway/session-restart-resume.js";
import { getSessionRowProjection } from "../../gateway/session-row-projection-access.js";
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
import { abortSessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { acknowledgeReplySessionTransition } from "../../sessions/session-controller.session-reader.js";
import { captureSessionControllerStop } from "../../sessions/session-controller.stop.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { linkOpenClawIdUserProfile } from "../../state/user-profile-openclaw-id.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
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
) {
  return runGatewayCronSessionEvent(
    {
      ...TEST_SCHEDULED_TURN,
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

it("does not replay a queued webhook after a transcript hook reads and blocks it", ({
  signal,
  onTestFinished,
}) =>
  runEventFixture("notice-retry", onTestFinished, async (state) => {
    const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
    const scope = { agentId: "main", sessionKey: "agent:main:notice" };
    const due = Date.now();
    await replaceSessionEntry(scope, {
      sessionId: "notice",
      updatedAt: due,
      permissionMode: "full",
    });
    const job = makeCronJob({
      agentId: scope.agentId,
      sessionTarget: `session:${scope.sessionKey}`,
      schedule: { kind: "at", at: new Date(due).toISOString() },
      state: { runningAtMs: due, nextRunAtMs: due },
      delivery: { mode: "none" },
    });
    const text = "Import finished";
    const gateway = () => createGatewayCronTargetResolver(state.env, { warn() {} });
    onTestFinished(resetSystemEventsForTest);
    await gateway().deferSessionEvent(text, job, undefined, () => {}, due);
    const block = vi.fn((_event: unknown) => ({ block: true }));
    globalHooks.initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_message_write", handler: block }]),
    );
    onTestFinished(globalHooks.resetGlobalHookRunner);
    await runCronSessionTurn({
      ...TEST_SCHEDULED_TURN,
      ...scope,
      cfg,
      job,
      text: request,
      deliveryAttemptFence: null,
      abortSignal: signal,
    });
    expect(JSON.stringify(block.mock.calls)).toContain(text);
    resetSystemEventsForTest();
    await gateway().restoreDeferredSessionEvents(job);
    expect(peekSystemEventEntries(scope.sessionKey)).toEqual([]);
  }));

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
    const committed = createDeferred();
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
      await withinTest(
        awaitGateBeforeSettlement(committed.promise, receipt.settled, "input never staged"),
        signal,
      );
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
          const queued = createDeferred();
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
          await withinTest(
            awaitGateBeforeSettlement(queued.promise, scheduled, "automation never queued"),
            signal,
          );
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

it.for(["resume", "cancel", "membership removal"] as const)(
  "lets a conversational turn pass a parked automation before %s",
  async (action, { signal }) => {
    await withOpenClawTestState(
      { label: "session-event-provider-wait", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const scope = { agentId: "main", sessionKey: "agent:main:provider-wait" };
        const stopWaiting = new AbortController();
        const parked = createDeferred();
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
        let cron: CronService | undefined;
        let memberActive = true;
        let scheduled: ReturnType<typeof runCronSessionTurn> | undefined;
        try {
          const config = completionConfig(state.workspaceDir);
          const context = createContext([], () => config);
          const member =
            action === "membership removal" ? memberSourceCase("removed member") : undefined;
          if (member) {
            config.gateway = { ...member.cfg.gateway, openclawId: { enabled: true } };
          }
          await configureEventState(state, config);
          await replaceSessionEntry(scope, {
            sessionId: "provider-wait",
            lifecycleRevision: "original",
            ...(member ? { sandbox: "required" as const } : {}),
            permissionMode: "full",
            updatedAt: Date.now(),
          });
          if (member) {
            const { profileId, openclawIdPrincipal: principal } =
              member.operatorSource.source.snapshot;
            if (principal?.kind !== "member") {
              throw new Error("Expected a scheduled member");
            }
            linkOpenClawIdUserProfile(
              { profileId, accountId: principal.accountId, email: null },
              {},
            );
            setOpenClawIdMemberAccountLookup((id) => memberActive && id === principal.accountId);
            setOpenClawIdTunnelPrincipalLookup(() => (memberActive ? principal : undefined));
            job.operatorSource = member.operatorSource;
            job.operatorSource.executionRevision = resolveCronOperatorExecutionRevision(job);
            job.state.nextRunAtMs = Date.now() + 60_000;
            const storePath = path.join(state.stateDir, "parked-cron.json");
            await writeCronStoreSnapshot({ storePath, jobs: [job] });
            cron = new CronService({
              storePath,
              cronEnabled: true,
              defaultAgentId: scope.agentId,
              scheduler: createTestGatewayScheduler(),
              log: noopLogger,
              enqueueSystemEvent() {},
              runIsolatedAgentJob: async () => ({ status: "ok" }),
            });
            context.cron = cron;
            context.resolveGatewayContext = () => context;
            await cron.start();
          }
          const runScheduled = createScheduledGatewayRunner(member ? () => context : undefined);
          scheduled = runScheduled(() =>
            runCronSessionTurn({
              ...TEST_SCHEDULED_TURN,
              ...scope,
              cfg: config,
              job,
              text: scheduledText,
              deliveryAttemptFence: member
                ? { beforeAttempt: async () => {}, assertCurrent() {} }
                : null,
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
          await withinTest(
            awaitGateBeforeSettlement(parked.promise, scheduled, "automation never parked"),
            signal,
          );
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
          } else if (member) {
            memberActive = false;
            allowed = true;
            release.resolve();
            await expect(withinTest(scheduled, signal)).resolves.toMatchObject({
              status: "error",
              executionStarted: false,
              errorClassification: { kind: "permanent" },
              error: expect.stringContaining(
                "operator authority that created this automation was refused",
              ),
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
          if (action === "membership removal") {
            setOpenClawIdMemberAccountLookup(undefined);
            setOpenClawIdTunnelPrincipalLookup(undefined);
            cron?.stop();
            await cron?.waitForIdle();
          }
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
  { result: "thrown" },
  { result: "progress", notification: "none" },
  { result: "progress", notification: "stale" },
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
    const failed = scenario.result === "failed" || scenario.result === "thrown";
    const notification = "notification" in scenario ? scenario.notification : undefined;
    const nativeOnly = notification === "native-only";
    const otherConversation = notification === "other-conversation";
    const conversationOnly = notification === "conversation" || nativeOnly || otherConversation;
    const notificationDisabled = notification === "none";
    const unavailable = notification === "unavailable";
    const stale = notification === "stale";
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
        if (stale) {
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
        if (stale) {
          const started = Date.now();
          const due = started - 4 * 60 * 60_000;
          job.sessionTarget = "main";
          job.schedule = { kind: "at", at: new Date(due).toISOString() };
          job.state = { runningAtMs: started, nextRunAtMs: due };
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
          if (scenario.result === "thrown") {
            throw new Error(failure);
          }
          if (failed) {
            return {
              payloads: [{ text: failure, isError: true }],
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
          expect(facts.map((fact) => fact?.content)).toEqual(
            progress && !nativeOnly ? [[{ type: "text", text: summary }]] : [],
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
              "notification" in scenario || "messageTool" in scenario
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
          } else if (scenario.result === "failed") {
            expect(sendText.mock.calls.some(([sent]) => sent.text.includes(failure))).toBe(true);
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

async function prepareAutomationSession(
  state: OpenClawTestState,
  name: string,
  entry: Partial<Parameters<typeof replaceSessionEntry>[1]> = {},
) {
  await configureEventState(state, completionConfig(state.workspaceDir));
  const scope = { agentId: "main", sessionKey: `agent:main:automation-${name}` };
  const sessionId = `automation-${name}-session`;
  await replaceSessionEntry(scope, {
    sessionId,
    updatedAt: Date.now(),
    permissionMode: "full",
    ...entry,
  });
  return { scope, sessionId };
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

it("reports a removed session worktree instead of its missing path", async ({ signal }) => {
  await withOpenClawTestState(
    { label: "automation-removed-worktree", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const { scope } = await prepareAutomationSession(state, "removed-worktree", {
        spawnedCwd: path.join(state.workspaceDir, "removed-checkout"),
        worktree: { id: "removed-worktree", branch: "removed", repoRoot: state.workspaceDir },
      });
      model.mockReset();
      const startedAt = Date.now();
      const text = "Check the checkout.";
      const job = silentJob("removed-worktree-job", scope.sessionKey, text, startedAt);
      try {
        const outcome = await runScheduledEvent(state, signal, job, text);
        expect(outcome).toMatchObject({
          status: "error",
          error: expect.stringContaining(
            "Bound automation worktree is missing, retired, or mismatched.",
          ),
          executionStarted: false,
        });
        expect(model).not.toHaveBeenCalled();
      } finally {
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
      }
    },
  );
});

it.for(["retained", "missing"] as const)(
  "resumes an edited Memory import with %s original input across restart events",
  async (original, { signal, onTestFinished }) => {
    await runEventFixture("memory-restart-input", onTestFinished, async (state) => {
      const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
      const context = createContext([], () => cfg);
      Object.assign(context, createDirectChatContext(context));
      let activeContext = context;
      const profile = ensureProfileForEmail("memory-restart@example.test");
      const fixture = await createOperatorRecoveryFixture({
        stateDir: state.stateDir,
        context,
        config: cfg,
        profileId: profile.id,
        device: pairedOperator(),
        sessionKey: "agent:main:memory-import",
        sessionId: "memory-import",
      });
      const selection: MemoryScribeSelection = {
        kind: "memory",
        sources: ["memory-md", "sessions"],
        automatic: true,
        instructionsFromInput: true,
      };
      const originalRunId = "original-memory-import";
      const inputIdempotencyKey = `${originalRunId}:user`;
      const instructions = "Keep notebook decisions.\n  Preserve uncertainty.";
      const owner = expectDefined(await fixture.restore(), "original requester");
      try {
        const recovery = expectDefined(
          captureChatRunRecoveryStart({
            runId: originalRunId,
            sessionKey: fixture.target.sessionKey,
            entry: fixture.entry,
            authority: owner.authority,
            originatingChannel: INTERNAL_MESSAGE_CHANNEL,
            memoryImport: selection,
            inputIdempotencyKey,
          }),
          "Memory restart marker",
        );
        await replaceSessionEntry(fixture.target, {
          ...fixture.entry,
          permissionMode: "full",
          lifecycleRunId: originalRunId,
          activeWriterRunId: originalRunId,
          status: "interrupted",
          updatedAt: Date.now(),
          resumeAfterRestart: createLiveRestartResumeMarker(
            { lifecycleRunId: originalRunId, ...recovery },
            { sourceRunId: originalRunId },
          ),
        });
      } finally {
        owner.release();
      }
      if (original === "retained") {
        await appendTranscriptMessage(fixture.target, {
          message: {
            role: "user",
            content: instructions,
            timestamp: Date.now(),
            idempotencyKey: inputIdempotencyKey,
            provenance: { kind: "external_user" },
            __openclaw: {
              knowledgeMemorySources: selection.sources,
              knowledgeMemoryAutomatic: true,
              knowledgeMemoryInstructionsFromInput: true,
            },
          },
        });
      }
      const receipts: ReturnType<typeof enqueueSessionEventForHost>[] = [];
      const enqueue = enqueueSessionEventForHost;
      using handoff = vi
        .spyOn(await import("./session-event-handoff.js"), "enqueueSessionEventForHost")
        .mockImplementation((...args) => {
          const receipt = enqueue(...args);
          receipts.push(receipt);
          return receipt;
        });
      globalHooks.initializeGlobalHookRunner(
        createMockPluginRegistry([
          {
            hookName: "before_message_write",
            handler: (event: unknown) => {
              const message = asOptionalRecord(asOptionalRecord(event)?.message);
              if (!message) {
                throw new Error("Expected a transcript message in the rewrite hook.");
              }
              const provenance = asOptionalRecord(message.provenance);
              if (message.role === "user" && provenance?.sourceTool === "restart") {
                return {
                  message: { ...message, content: "Hook-rewritten restart context." },
                };
              }
              return undefined;
            },
          },
        ]),
      );
      const execute = vi.fn(async () => ({
        content: [],
        details: {
          importSummary: {
            complete: true,
            read: 1,
            saved: 0,
            alreadyKnown: 1,
            skipped: 0,
            unfinished: 0,
          },
        },
      }));
      const executionRunIds: string[] = [];
      const entered = [createDeferred(), createDeferred()];
      const release = [createDeferred(), createDeferred()];
      const readHistory = async () => {
        await initializeSessionReadContext(activeContext);
        await expectDefined(
          getSessionRowProjection(activeContext),
          "history projection",
        ).ensureMaterialized();
        return expectHistorySuccess(
          await requestHistory(
            "chat.history",
            { sessionKey: fixture.target.sessionKey },
            activeContext,
            fixture.client,
            undefined,
            true,
          ),
        );
      };
      model.mockReset().mockImplementation(async (params) => {
        await startEmbeddedTurn(params, "Memory restart turn");
        expect(params.toolBindings?.knowledge_scribe).toEqual(selection);
        const recorder = expectDefined(params.userTurnTranscriptRecorder, "restart recorder");
        expect(recorder.message?.content).toBe(instructions);
        expect(recorder.getPersistedMessage?.()).toMatchObject({
          content: "Hook-rewritten restart context.",
          __openclaw: { runId: params.runId },
          provenance: {
            kind: "internal_system",
            sourceTool: "restart",
            runId: executionRunIds.at(-1) ?? originalRunId,
          },
        });
        expect(recorder.message?.["__openclaw"]?.runId).toBeUndefined();
        executionRunIds.push(params.runId);
        const current = await readSessionEntryInWorker(fixture.target);
        expect(current?.resumeAfterRestart).toMatchObject({
          sourceRunId: params.runId,
          memoryImport: selection,
          inputIdempotencyKey,
        });
        const text = await runAutomaticMemoryImport({
          selection: params.toolBindings?.knowledge_scribe,
          inputMessage: recorder.message,
          tools: [{ ...createStubTool("knowledge_memory_import_progress"), execute }],
          signal: params.abortSignal,
        });
        const index = executionRunIds.length - 1;
        entered[index]!.resolve();
        await release[index]!.promise;
        if (index === 0) {
          throw createAgentRunRestartAbortError();
        }
        const report = expectDefined(text, "import report");
        const transcript = guardSessionManager(
          await SessionManager.openAsync(fixture.target, state.workspaceDir),
          {
            agentId: fixture.target.agentId,
            sessionKey: fixture.target.sessionKey,
            runId: params.runId,
          },
        );
        await transcript.appendMessageAsync(
          makeAgentAssistantMessage({
            content: [{ type: "text", text: report }],
            stopReason: "stop",
            timestamp: Date.now(),
          }),
        );
        return {
          payloads: [{ text: report }],
          meta: { durationMs: 1 },
        };
      });
      const warn = vi.fn();
      let recovering: Promise<void> | undefined;
      try {
        recovering = resumeMarkedSessions({ context, signal, log: { warn } });
        await withinTest(recovering, signal);
        if (original === "missing") {
          await withinTest(Promise.all(receipts.map((receipt) => receipt.settled)), signal);
          expect(model).not.toHaveBeenCalled();
          expect(execute).not.toHaveBeenCalled();
          expect(JSON.stringify(await loadTranscriptEvents(fixture.target))).toContain(
            "original Memory import input is unavailable",
          );
        } else {
          const firstReceipt = expectDefined(receipts[0], "first restart execution");
          await withinTest(
            awaitGateBeforeSettlement(
              entered[0]!.promise,
              firstReceipt.settled,
              "import never resumed",
            ),
            signal,
          );
          const running = await readHistory();
          expect(running.continuation).toEqual({
            source: "restart",
            runId: executionRunIds[0],
            sourceRunIds: [originalRunId],
          });
          assert(Array.isArray(running.messages));
          expect(running.messages).toMatchObject([
            {
              role: "user",
              content: instructions,
              provenance: { kind: "external_user" },
              __openclaw: {
                knowledgeMemorySources: selection.sources,
                knowledgeMemoryAutomatic: true,
                knowledgeMemoryInstructionsFromInput: true,
              },
            },
          ]);
          const humanInput = running.messages[0];
          expect(
            asOptionalRecord(asOptionalRecord(humanInput)?.["__openclaw"])?.runId,
          ).toBeUndefined();
          await persistRunningSessionsForRestart({ cfg });
          const first = await readSessionEntryInWorker(fixture.target);
          expect(first?.resumeAfterRestart?.inputIdempotencyKey).toBe(inputIdempotencyKey);
          expect(first?.resumeAfterRestart?.sourceRunId).not.toBe(originalRunId);
          release[0]!.resolve();
          await withinTest(firstReceipt.settled, signal);
          const restartedContext = createContext([], () => cfg);
          Object.assign(restartedContext, createDirectChatContext(restartedContext));
          restartedContext.resolveGatewayContext = () => restartedContext;
          activeContext = restartedContext;
          recovering = resumeMarkedSessions({ context: restartedContext, signal, log: { warn } });
          await withinTest(recovering, signal);
          const secondReceipt = expectDefined(receipts[1], "second restart execution");
          await withinTest(
            awaitGateBeforeSettlement(
              entered[1]!.promise,
              secondReceipt.settled,
              "second import never resumed",
            ),
            signal,
          );
          expect(executionRunIds[1]).not.toBe(executionRunIds[0]);
          const resumed = await readHistory();
          expect(resumed.continuation).toMatchObject({
            source: "restart",
            runId: executionRunIds[1],
            sourceRunIds: expect.arrayContaining([executionRunIds[0]]),
          });
          expect(resumed.messages).toEqual(running.messages);
          release[1]!.resolve();
          await withinTest(secondReceipt.settled, signal);
          const completed = await readHistory();
          assert(Array.isArray(completed.messages));
          expect(completed.messages).toMatchObject([
            humanInput,
            {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: "Scribe status: done — Read 1 sources. Saved 0 facts. Already known: 1. Skipped: 0. Unfinished: 0.",
                },
              ],
              __openclaw: {
                runId: executionRunIds[1],
                continuation: {
                  source: "restart",
                  runId: executionRunIds[1],
                  sourceRunIds: [executionRunIds[0], originalRunId],
                },
              },
            },
          ]);
          expect(completed.messages[0]).toEqual(humanInput);
          expect(handoff).toHaveBeenCalledTimes(2);
          expect(model).toHaveBeenCalledTimes(2);
          expect(execute.mock.calls.map((call) => call.slice(1, 2))).toEqual([
            [{ operation: "import", instructions }],
            [{ operation: "import", instructions }],
          ]);
          const messages = (await loadTranscriptEvents(fixture.target)).flatMap((event) => {
            const message = readTranscriptEventMessage(event);
            return message ? [message] : [];
          });
          expect(messages.filter((message) => message.content === instructions)).toHaveLength(1);
        }
      } finally {
        for (const gate of release) {
          gate.resolve();
        }
        await recovering?.catch(() => {});
        for (const receipt of receipts) {
          receipt.cancel();
        }
        await Promise.allSettled(receipts.map((receipt) => receipt.settled));
        model.mockReset();
        globalHooks.resetGlobalHookRunner();
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
      }
    });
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
