import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { createCronRegressionState } from "../../../test/helpers/cron/service-regression-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { acceptCompactionSuccessor } from "../../agents/embedded-agent-runner/compaction-successor.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { createUnrecordedScheduledAccountRefusal } from "../../agents/scheduled-unrecorded-account.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import { WorkspaceAccessUnavailableError } from "../../agents/workspace-access.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/outbound.types.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-writable.js";
import { resolveAdmittedCronCompletionStatus } from "../../cron/completion-status.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { resolveCronRunErrorReason } from "../../cron/run-error-reason.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import type { DeferredCronNotifications } from "../../cron/service/state.js";
import { applyJobResult } from "../../cron/service/timer-outcomes.js";
import { runCronSessionTurn } from "../../cron/session-run.js";
import { createChatAbortSignalReason } from "../../gateway/chat-abort.js";
import { createScheduledGatewayRunner } from "../../gateway/scheduled-run-gateway-context.js";
import { runGatewayCronSessionEvent } from "../../gateway/server-cron-event-dispatch.js";
import { createGatewayCronTargetResolver } from "../../gateway/server-cron-targets.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { peekSystemEventEntries, resetSystemEventsForTest } from "../../infra/system-events.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { acknowledgeReplySessionTransition } from "../../sessions/session-controller.session-reader.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { admitReplyTurn, runWithReplyOperationLifecycleAdmission } from "./reply-turn-admission.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import { configureEventState, startEmbeddedTurn } from "./session-event.test-support.js";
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

// Queue/readmission is covered by session-event-config-readmission.test.ts's
// queued Gmail and scheduled destination cases; result settlement is admission-independent.
it.for([
  { result: "progress" },
  { result: "no_change" },
  { result: "failed" },
  { result: "thrown" },
  { result: "progress", notification: "none" },
  { result: "progress", notification: "conversation" },
  { result: "no_change", notification: "conversation" },
  { result: "progress", notification: "unavailable" },
  { result: "progress", notification: "native-only" },
  { result: "progress", notification: "conversation", alias: "main-key" },
  { result: "progress", notification: "conversation", alias: "agent" },
  { result: "progress", notification: "conversation", alias: "global-main" },
  { result: "progress", notification: "other-conversation" },
  { result: "progress", messageTool: true },
  { result: "progress", messageTool: "mirror" },
] as const)(
  "settles automation $result ($notification/$messageTool/$alias) through its shared session owner",
  async (scenario, { signal }) => {
    const progress = scenario.result === "progress";
    const failed = scenario.result === "failed" || scenario.result === "thrown";
    const notification = "notification" in scenario ? scenario.notification : undefined;
    const nativeOnly = notification === "native-only";
    const otherConversation = notification === "other-conversation";
    const conversationOnly = notification === "conversation" || nativeOnly || otherConversation;
    const notificationDisabled = notification === "none";
    const unavailable = notification === "unavailable";
    const deliveryFails = unavailable || nativeOnly;
    const alias = "alias" in scenario ? scenario.alias : undefined;
    const globalScope = alias === "global-main";
    const result = progress ? { outcome: "progress", summary } : { outcome: "no_change" };
    await withOpenClawTestState(
      { label: "automation-shared-result", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const cfg = completionConfig(state.workspaceDir);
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
        setRuntimeConfigSnapshot(cfg);
        await state.writeConfig(cfg);
        openOpenClawStateDatabase();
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
        let automationRunId: string | undefined;
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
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
          const outcome = await runGatewayCronSessionEvent(
            {
              occurrence: TEST_SCHEDULED_OCCURRENCE,
              job,
              text: request,
              admissionSource: "operator-schedule",
              deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
              abortSignal: signal,
              assertCurrent() {},
            },
            createGatewayCronTargetResolver(state.env, { warn() {} }).resolveCronTarget,
          );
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
          if (progress) {
            expect(outcome).toMatchObject({
              summary,
              delivered: !notificationDisabled && !deliveryFails,
            });
            expect(Boolean(outcome.deliveryError)).toBe(unavailable);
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
              expect(JSON.stringify(delivered.map((message) => message?.content))).toContain(
                `[${job.name}]`,
              );
            }
            expect(sendText.mock.calls.map(([sent]) => sent.text)).toEqual(
              "notification" in scenario || "messageTool" in scenario
                ? []
                : ["Reasoning for the report.", summary],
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

it.for(["stored", "direct", "unrelated"] as const)(
  "records %s failure without expanding private causes or chat text",
  async (source, { signal }) => {
    await withOpenClawTestState(
      { label: "automation-account-refusal", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const cfg = completionConfig(state.workspaceDir);
        setRuntimeConfigSnapshot(cfg);
        await state.writeConfig(cfg);
        openOpenClawStateDatabase();
        const scope = { agentId: "main", sessionKey: "agent:main:automation-account-refusal" };
        const sessionId = "automation-account-refusal-session";
        await replaceSessionEntry(scope, {
          sessionId,
          updatedAt: Date.now(),
          permissionMode: "full",
        });
        const refusal =
          source === "unrelated"
            ? new Error("Synthetic outer failure", {
                cause: new Error("Synthetic private nested detail"),
              })
            : createUnrecordedScheduledAccountRefusal({
                runtime: "codex",
                modelRef: "openai/gpt-5.5",
                profileId: source === "stored" ? "openai:synthetic-account" : undefined,
              });
        model.mockReset().mockImplementation(async (params) => {
          await admitModelTurn(params);
          throw refusal;
        });
        try {
          const outcome = await runGatewayCronSessionEvent(
            {
              occurrence: TEST_SCHEDULED_OCCURRENCE,
              job: makeCronJob({
                id: "account-refusal-job",
                agentId: "main",
                sessionTarget: `session:${scope.sessionKey}`,
                delivery: { mode: "none" },
                payload: { kind: "agentTurn", message: "Supervise the synthetic work." },
              }),
              text: "Supervise the synthetic work.",
              admissionSource: "operator-schedule",
              deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
              abortSignal: signal,
              assertCurrent() {},
            },
            createGatewayCronTargetResolver(state.env, { warn() {} }).resolveCronTarget,
          );
          expect(outcome.status).toBe("error");
          expect(outcome.error).toContain(refusal.message);
          expect(outcome.error).not.toContain("Synthetic private nested detail");
          if (source !== "unrelated") {
            expect(outcome).toMatchObject({
              errorClassification: { kind: "permanent" },
              failureNotificationDetail: { kind: "inference-account-unrecorded" },
            });
            expect(outcome.diagnostics?.summary).toContain(
              "Automation has no recorded inference account",
            );
          }
          const transcript = JSON.stringify(
            (await loadTranscriptEvents({ ...scope, sessionId })).map(readTranscriptEventMessage),
          );
          expect(transcript).not.toContain("no recorded inference account");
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
        const cfg = completionConfig(state.workspaceDir);
        setRuntimeConfigSnapshot(cfg);
        await state.writeConfig(cfg);
        openOpenClawStateDatabase();
        const scope = { agentId: "main", sessionKey: "agent:main:automation-owned-stop" };
        await replaceSessionEntry(scope, {
          sessionId: "automation-owned-stop-session",
          updatedAt: Date.now(),
          permissionMode: "full",
        });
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
            owner.abort(createChatAbortSignalReason("auth-revoked"));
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
        const job = makeCronJob({
          id: "owned-stop-job",
          agentId: "main",
          sessionTarget: `session:${scope.sessionKey}`,
          schedule: { kind: "at", at: new Date(startedAt).toISOString() },
          state: { nextRunAtMs: startedAt },
          delivery: { mode: "none" },
          payload: { kind: "agentTurn", message: "Wait for cancellation." },
        });
        try {
          const outcome = await runGatewayCronSessionEvent(
            {
              occurrence: TEST_SCHEDULED_OCCURRENCE,
              job,
              text: "Wait for cancellation.",
              admissionSource: "operator-schedule",
              deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent() {} },
              abortSignal: signal,
              assertCurrent() {},
            },
            createGatewayCronTargetResolver(state.env, { warn() {} }).resolveCronTarget,
          );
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
          // A run failure records no auto-disable notice; this job has no alert route.
          expect(deferredNotifications).toEqual([]);
        } finally {
          await drainGlobalSingletonLifecycleState("restart");
          resetSystemEventsForTest();
        }
      },
    );
  },
);

/** What remote skill discovery throws while the workspace node is absent. */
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

/** Run one restart input; `node` decides each pre-admission skill discovery attempt. */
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
    // The window opens at the first attempt: one retry inside it, none after it.
    skewMs += attempt === 1 ? 30_000 : 31_000;
    throw workspaceDisconnect(false);
  });
  expect(result.outcome).toMatchObject({ status: "failed", executionStarted: false });
  expect(result.outcome.error).toContain("Remote workspace skill discovery failed");
  expect(result).toMatchObject({ discoveries: 2, runs: 0 });
  expect(clock).toHaveBeenCalled();
});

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
              occurrence: TEST_SCHEDULED_OCCURRENCE,
              admissionSource: "requester-schedule",
              assertCurrent: () => {},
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
