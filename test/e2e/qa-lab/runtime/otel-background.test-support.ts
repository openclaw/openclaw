import {
  createAiTransportHost,
  createApiRegistry,
  createLlmRuntime,
  runWithAiTransportHost,
} from "@openclaw/ai";
import { expect } from "vitest";
import { ensureCustomApiRegistered } from "../../../../src/agents/custom-api-registry.js";
import { runHostPreparedIsolatedCompletion } from "../../../../src/agents/host-prepared-isolated-completion.js";
import { observeIsolatedCompletionUsage } from "../../../../src/agents/isolated-completion-diagnostics.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../../../../src/agents/run-termination.js";
import { makeAgentAssistantMessage } from "../../../../src/agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../../../src/agents/test-helpers/provider-model-fixture.js";
import { runUtilityCompletion } from "../../../../src/agents/utility-completion.js";
import { registerReplyDispatcherSettledTask } from "../../../../src/auto-reply/dispatch-dispatcher.js";
import { throwIfDispatchInterrupted } from "../../../../src/auto-reply/reply/dispatch-from-config.abort.js";
import { noteDispatchProcessedOutcome } from "../../../../src/auto-reply/reply/dispatch-processed-outcome.js";
import { finalizeInboundContext } from "../../../../src/auto-reply/reply/inbound-context.js";
import { captureReplyDispatchDeliveryOutcome } from "../../../../src/auto-reply/reply/reply-dispatcher.js";
import {
  ReplySessionInitConflictError,
  runWithSessionInitConflictRetry,
} from "../../../../src/auto-reply/reply/session-init-conflict-retry.js";
import { bindRequesterProfile } from "../../../../src/auto-reply/requester-profile.js";
import { runPreparedChannelTurn } from "../../../../src/channels/turn/execution.js";
import { createChannelPartialDeliveryError } from "../../../../src/channels/turn/partial-delivery-error.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  getRuntimeConfigSourceSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../../src/config/runtime-snapshot.js";
import { OperatorRefusalError } from "../../../../src/gateway/operator-refusal.js";
import { createAbortError } from "../../../../src/infra/abort-signal.js";
import {
  areDiagnosticsEnabledForProcess,
  emitInternalDiagnosticEvent,
  emitTrustedDiagnosticEvent,
  runWithCronJobDiagnostics,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../../../../src/infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../../src/infra/diagnostic-trace-context.js";
import {
  runWithBackgroundCompletionTrace,
  runWithExportedDiagnosticTraceContext,
} from "../../../../src/infra/diagnostic-trace-propagation.js";
import { deliverOutboundPayloadsCore } from "../../../../src/infra/outbound/deliver-core.js";
import { createUnmodifiedPreparedOutboundBatch } from "../../../../src/infra/outbound/prepared-batch.js";
import { bindModelLlmRuntime } from "../../../../src/llm/model-runtime-binding.js";
import { createAssistantMessageEventStream } from "../../../../src/llm/utils/event-stream.js";
import { logMessageDispatchStarted } from "../../../../src/logging/diagnostic.js";
import { createDiagnosticMessageLifecycle } from "../../../../src/logging/message-lifecycle.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../../../src/plugins/runtime.js";
import { withAgentDatabasePreparationContext } from "../../../../src/state/agent-database-preparation-context.js";
import {
  createDirectOutboundTestAdapter,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../../../../src/test-utils/channel-plugins.js";

export {
  runWithDashboardTurnTrace,
  startDiagnosticGatewayHttpSpan,
} from "../../../../src/infra/diagnostic-trace-propagation.js";
export {
  logMessageDispatchStarted,
  logMessageProcessed,
} from "../../../../src/logging/diagnostic.js";

export function runOtelBackgroundCompletion(
  purpose: "session-observer" | "session-activity-summary" | "conversation-label" | "skill-diet",
  beforeBackup?: () => Promise<void>,
  hostPrepared = false,
) {
  const run = () => runAttempts(purpose, beforeBackup, hostPrepared);
  return purpose === "conversation-label" || purpose === "skill-diet"
    ? runWithBackgroundCompletionTrace(purpose, run)
    : run();
}

function runAttempts(
  purpose: Parameters<typeof runOtelBackgroundCompletion>[0],
  beforeBackup?: () => Promise<void>,
  hostPrepared = false,
) {
  const config = {
    agents: {
      defaults: { utilityModel: { primary: "local/primary", fallbacks: ["local/backup"] } },
    },
  };
  return runUtilityCompletion(
    {
      purpose,
      config,
      provider: "local",
      model: "primary",
      agentId: "main",
      useUtilityModel: true,
      prompt: "Synthetic task",
      systemPrompt: "",
      timeoutMs: 1000,
      classifyResult: ({ model }) =>
        model === "primary" ? { message: "invalid JSON", code: "invalid_response" } : undefined,
    },
    async ({ provider, model, purpose: attemptPurpose }) => {
      if (model === "backup") {
        await beforeBackup?.();
      }
      if (hostPrepared) {
        const fixture = makeProviderModelFixture({
          id: model,
          provider,
          api: "synthetic-completion",
          baseUrl: "https://example.test",
        });
        const registry = createApiRegistry();
        ensureCustomApiRegistered(registry, fixture.api, () => {
          const stream = createAssistantMessageEventStream();
          stream.push({
            type: "done",
            reason: "stop",
            message: makeAgentAssistantMessage({
              api: fixture.api,
              provider,
              model,
              content: [{ type: "text", text: "done" }],
            }),
          });
          return stream;
        });
        const completion = await runWithAiTransportHost(createAiTransportHost(), () =>
          runHostPreparedIsolatedCompletion({
            agentId: "main",
            agentDir: ".",
            workspaceDir: ".",
            config,
            provider,
            modelId: model,
            authorization: {
              owner: "host",
              model: bindModelLlmRuntime(fixture, createLlmRuntime(registry)),
              auth: { mode: "api-key", source: "test" },
            },
            purpose: attemptPurpose,
            systemPrompt: "",
            prompt: "Synthetic task",
            timeoutMs: 1000,
          }),
        );
        expect(completion.assistant).toMatchObject({
          provider,
          model,
          stopReason: "stop",
          content: [{ type: "text", text: "done" }],
        });
      }
      const result = {
        provider,
        model,
        text: "done",
        owner: { kind: "harness", id: "test" } as const,
        usage: { output: 1, cost: { total: 0, totalOrigin: "provider-billed" as const } },
      };
      return observeIsolatedCompletionUsage<typeof result>(
        {
          config,
          agentId: "main",
          agentDir: ".",
          purpose: attemptPurpose,
          completionId: purpose,
          runtimeKind: "harness",
          provider,
          model,
        },
        async () => result,
        (value) => value,
      );
    },
  );
}

export { runWithWorkshopTrace } from "../../../../src/plugin-sdk/skill-workshop-host-runtime.js";

export function sendOtelCronAnnouncement() {
  const message = { channel: "cron", trace: createDiagnosticTraceContext() };
  const job = { id: "test-job", name: "Daily report" };
  const harness = {
    runId: "cron-run",
    harnessId: "openclaw",
    trace: createChildDiagnosticTraceContext(message.trace),
  };
  return runWithDiagnosticTraceContext(message.trace, () =>
    runWithCronJobDiagnostics(
      job,
      (runId) => runId === harness.runId,
      async () => {
        emitInternalDiagnosticEvent({
          type: "message.dispatch.started",
          ...message,
          source: "cron-isolated",
        });
        emitTrustedDiagnosticEvent({ type: "harness.run.started", ...harness });
        emitTrustedDiagnosticEvent({
          type: "harness.run.completed",
          ...harness,
          outcome: "completed",
          durationMs: 1,
        });
        await waitForDiagnosticEventsDrained();
        const result = await deliverAnnouncement(harness.trace);
        await deliverAnnouncement(createDiagnosticTraceContext());
        await waitForDiagnosticEventsDrained();
        emitInternalDiagnosticEvent({
          type: "message.processed",
          ...message,
          outcome: "completed",
        });
        return result;
      },
    ),
  );
}

export async function sendReplyWithDiagnosticsOff() {
  const enabled = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(false);
  try {
    return await sendOtelChannelReply("telegram", "late");
  } finally {
    setDiagnosticsEnabledForProcess(enabled);
  }
}

export async function sendOtelGroupThreadReply(
  delivered: string[],
  failure:
    | "throw"
    | "reported"
    | "both"
    | "handoff"
    | "partial"
    | "unsent"
    | "repeat"
    | "reset"
    | "skip-last"
    | "mixed"
    | "adapter"
    | "reset-first"
    | "sender-denied"
    | "source-failure"
    | "adoption-failure"
    | "retry",
  captureContent = true,
) {
  const channel = failure === "sender-denied" ? "qqbot" : "telegram";
  const routeSessionKey = "agent:routed:telegram:group:example";
  const { dispatchInboundMessageWithBufferedDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  const previousConfig = getRuntimeConfigSnapshot();
  const previousSource = getRuntimeConfigSourceSnapshot();
  setRuntimeConfigSnapshot({ diagnostics: { otel: { enabled: true, captureContent } } });
  try {
    return await runPreparedChannelTurn({
      channel,
      routeSessionKey,
      storePath: ":memory:",
      ctxPayload: finalizeInboundContext({ SessionKey: routeSessionKey, Provider: channel }),
      recordInboundSession: async () => {},
      runDispatch: () =>
        dispatchInboundMessageWithBufferedDispatcher({
          cfg: {
            agents: { entries: { alice: {}, bob: {} } },
            broadcast: {
              strategy: "sequential",
              [`${channel}:example`]:
                failure === "repeat"
                  ? { agents: ["alice", "bob"], maxRounds: 2, maxTurns: 3 }
                  : failure === "reset"
                    ? ["alice"]
                    : ["alice", "bob"],
            },
            ...(failure === "sender-denied"
              ? { channels: { qqbot: { groupSenderAllowFrom: ["allowed"] } } }
              : {}),
          },
          ctx: {
            SessionKey: routeSessionKey,
            Provider: channel,
            Surface: channel,
            OriginatingChannel: channel,
            NativeChannelId: "example",
            ChatType: "group",
            MessageSid: "group-message",
            Body: "Synthetic group request",
            SenderId: "denied",
          },
          ...(failure === "adoption-failure"
            ? {
                replyOptions: {
                  turnAdoptionLifecycle: {
                    onAdopted: async () => {
                      throw new Error("synthetic adoption failure");
                    },
                  },
                },
              }
            : {}),
          dispatcherOptions: {
            beforeDeliver: (payload, info) => {
              if (
                (failure === "unsent" && info.participant?.agentId === "alice") ||
                (failure === "mixed" && payload.text === "Second payload")
              ) {
                throw new Error("synthetic rejection");
              }
              return payload;
            },
            deliver: async (payload, info) => {
              if (failure === "adapter" && info.participant?.agentId === "alice") {
                throw new Error("adapter failed");
              }
              delivered.push(payload.text ?? "");
              await deliverTestPayload(channel);
            },
          },
          dispatchReplyFromConfig: async (params) => {
            const { ctx, dispatcher } = params;
            if (
              (failure === "sender-denied" || failure === "source-failure") &&
              ctx.AgentId === "bob"
            ) {
              const { dispatchReplyFromConfig } =
                await import("../../../../src/auto-reply/reply/dispatch-from-config.js");
              if (failure === "source-failure") {
                return withAgentDatabasePreparationContext(
                  () => ({
                    hasPendingAgents: true,
                    registerInputRecovery: () => {},
                    isAgentInputRecoveryPending: () => false,
                    waitForAgentPreparation: async () => {
                      throw new Error("synthetic source failure");
                    },
                  }),
                  () => dispatchReplyFromConfig(params),
                );
              }
              return dispatchReplyFromConfig(params);
            }
            const lifecycle = createDiagnosticMessageLifecycle({
              enabled: true,
              channel,
              sessionKey: ctx.SessionKey,
              agentId: ctx.AgentId,
              sessionId: `session-${ctx.AgentId}`,
              userPrompt: `prompt-${ctx.AgentId}`,
              source: "dispatch",
              trackSessionState: false,
            });
            lifecycle.markProcessing();
            if (failure === "retry" && ctx.AgentId === "alice") {
              let attempts = 0;
              const result = await runWithSessionInitConflictRetry(
                async () => {
                  logMessageDispatchStarted({
                    channel,
                    sessionKey: ctx.SessionKey,
                    source: "replyResolver",
                  });
                  if (++attempts === 1) {
                    throw new ReplySessionInitConflictError(ctx.SessionKey ?? "example");
                  }
                  dispatcher.sendFinalReply({ text: "Synthetic reply" });
                  lifecycle.markProcessed("completed");
                  noteDispatchProcessedOutcome({ outcome: "completed" });
                  return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
                },
                { retryDelaysMs: [0], sleep: async () => {} },
              );
              expect(attempts).toBe(2);
              return result;
            }
            if (failure === "both") {
              logMessageDispatchStarted({
                channel,
                sessionKey: ctx.SessionKey,
                source: "replyResolver",
              });
            }
            if (failure === "skip-last" && ctx.AgentId === "bob") {
              const reason = "reply-operation-active";
              lifecycle.markProcessed("skipped", { reason });
              noteDispatchProcessedOutcome({ outcome: "skipped", reason });
              return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
            }
            if (
              !["skip-last", "sender-denied", "source-failure", "adoption-failure"].includes(
                failure,
              ) &&
              ctx.AgentId === "alice" &&
              ctx.MessageSid === "group-message"
            ) {
              if (failure === "reset" || failure === "reset-first") {
                const reason = "reply_operation_aborted";
                lifecycle.markProcessed("skipped", { reason });
                noteDispatchProcessedOutcome({ outcome: "skipped", reason });
                throw createAgentRunDirectAbortError("reset");
              }
              if (
                failure === "handoff" ||
                failure === "unsent" ||
                failure === "mixed" ||
                failure === "adapter"
              ) {
                if (failure === "mixed" || failure === "adapter") {
                  dispatcher.sendFinalReply({ text: "First payload" });
                  if (failure === "mixed") {
                    dispatcher.sendFinalReply({ text: "Second payload" });
                  }
                } else {
                  queueStatusHandoff(dispatcher);
                }
                lifecycle.markProcessed("completed");
                noteDispatchProcessedOutcome({ outcome: "completed" });
                return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
              }
              lifecycle.markProcessed("error", { error: "synthetic participant failure" });
              noteDispatchProcessedOutcome({
                outcome: "error",
                reason: "question-response-rejected",
              });
              if (failure === "reported") {
                return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
              }
              if (failure === "partial") {
                throw createChannelPartialDeliveryError(new Error("partial"), {
                  visibleReplySent: true,
                });
              }
              throw new Error("synthetic participant failure");
            }
            dispatcher.sendFinalReply({
              text: failure === "repeat" && ctx.AgentId === "bob" ? "@alice" : "Synthetic reply",
            });
            const outcome = failure === "both" ? "error" : "completed";
            lifecycle.markProcessed(outcome, {
              finalResponse: "Synthetic reply",
              error: "sibling error",
            });
            noteDispatchProcessedOutcome({ outcome });
            await waitForDiagnosticEventsDrained();
            return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
          },
        }),
    });
  } finally {
    await waitForDiagnosticEventsDrained();
    if (previousConfig) {
      setRuntimeConfigSnapshot(previousConfig, previousSource ?? undefined);
    } else {
      clearRuntimeConfigSnapshot();
    }
  }
}

function queueStatusHandoff(
  dispatcher: Parameters<typeof registerReplyDispatcherSettledTask>[0],
  events?: string[],
) {
  const payload = { text: "Synthetic continuation status" };
  const outcome = captureReplyDispatchDeliveryOutcome(payload);
  dispatcher.sendFinalReply(payload);
  registerReplyDispatcherSettledTask(dispatcher, async () => {
    const result = await outcome.promise;
    events?.push(`handoff:${result}`);
    if (result === "delivered") {
      throw new Error("synthetic handoff failure");
    }
  });
}

export async function settleOtelChannelReply(
  events: string[],
  failAt:
    | "observer"
    | "send"
    | "observer-then-send"
    | "send-then-observer"
    | "flush"
    | "suppressed",
  error: Error,
) {
  const { dispatchAssembledChannelTurn } =
    await import("../../../../src/channels/turn/lifecycle.js");
  const { dispatchInboundMessageWithBufferedDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  const group = failAt === "observer-then-send" || failAt === "send-then-observer";
  const observerFirst = failAt === "observer" || failAt === "observer-then-send";
  const sendError = observerFirst ? new Error("second send failed") : error;
  const observerError =
    observerFirst || failAt === "suppressed" ? error : new Error("second observer failed");
  const flush = Promise.withResolvers<never>();
  const channel = "telegram";
  const routeSessionKey = group
    ? "agent:main:telegram:group:example"
    : "agent:main:telegram:direct:example";
  return dispatchAssembledChannelTurn({
    cfg: group
      ? {
          agents: { entries: { alice: {}, bob: {} } },
          broadcast: { strategy: "sequential", "telegram:example": ["alice", "bob"] },
        }
      : {},
    agentId: "main",
    channel,
    routeSessionKey,
    storePath: ":memory:",
    ctxPayload: finalizeInboundContext({
      SessionKey: routeSessionKey,
      Provider: channel,
      Surface: channel,
      From: "test",
      To: "test",
      Body: "Synthetic request",
      ChatType: group ? "group" : "direct",
      NativeChannelId: "example",
      MessageSid: "synthetic-settlement",
    }),
    recordInboundSession: async () => {},
    dispatchReplyWithBufferedBlockDispatcher: ({ ctx, cfg, dispatcherOptions }) =>
      dispatchInboundMessageWithBufferedDispatcher({
        ctx,
        cfg,
        dispatcherOptions,
        dispatchReplyFromConfig: async ({ dispatcher }) => {
          dispatcher.sendFinalReply({ text: "Synthetic reply" });
          noteDispatchProcessedOutcome({ outcome: "completed" });
          return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
        },
      }),
    replyPipeline: failAt === "suppressed" ? { transformReplyPayload: () => null } : undefined,
    dispatcherOptions:
      failAt === "flush"
        ? {
            onSettled: () => {
              events.push("flush");
              flush.reject(sendError);
              throw sendError;
            },
          }
        : undefined,
    delivery: {
      deliver: async () => {
        const sent = events.length === 0 ? observerFirst : !observerFirst;
        events.push("send");
        return {
          visibleReplySent: false,
          finalization:
            failAt === "flush"
              ? flush.promise
              : sent
                ? Promise.resolve({ visibleReplySent: true, messageIds: ["visible"] })
                : Promise.reject(sendError),
        };
      },
      onDelivered: () => {
        events.push("observer");
        throw observerError;
      },
      onError: () => {
        events.push("send-error");
      },
    },
  });
}

export async function sendOtelStatusReply(events: string[]) {
  const channel = "telegram";
  const routeSessionKey = "agent:main:telegram:direct:example";
  const { dispatchInboundMessageWithBufferedDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  try {
    return await runPreparedChannelTurn({
      channel,
      routeSessionKey,
      storePath: ":memory:",
      ctxPayload: finalizeInboundContext({ SessionKey: routeSessionKey, Provider: channel }),
      recordInboundSession: async () => {},
      runDispatch: () =>
        dispatchInboundMessageWithBufferedDispatcher({
          cfg: {},
          ctx: { SessionKey: routeSessionKey, Provider: channel, ChatType: "direct" },
          dispatcherOptions: {
            deliver: async () => {
              await deliverTestPayload(channel);
              events.push("delivered");
            },
          },
          dispatchReplyFromConfig: async ({ dispatcher }) => {
            queueStatusHandoff(dispatcher, events);
            noteDispatchProcessedOutcome({ outcome: "completed" });
            return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
          },
        }),
    });
  } finally {
    await waitForDiagnosticEventsDrained();
  }
}

export async function sendOtelChannelReply(
  channel: string,
  phase:
    | "early"
    | "late"
    | "resolver"
    | "sessionless"
    | "untracked"
    | "failed"
    | "failed-after-processing"
    | "reset"
    | "early-reset"
    | "early-reset-no-note"
    | "early-restart-no-note"
    | "restart"
    | "settlement-after-skip"
    | "adapter-abort"
    | "partial-delivery"
    | "partial-after-error"
    | "deferred-after-error"
    | "fresh-send-after-error"
    | "settled-send-after-error"
    | "chunk-failure"
    | "fresh-cleanup-after-error"
    | "reported-error"
    | "recovered"
    | "refused"
    | "refusal-thrown",
) {
  if (phase === "untracked") {
    await runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () =>
      deliverTestPayload(channel),
    );
    await waitForDiagnosticEventsDrained();
    return undefined;
  }
  const routeSessionKey = `agent:main:${channel}:direct:test`;
  const sessionKey = phase === "sessionless" ? undefined : routeSessionKey;
  const turn = await runPreparedChannelTurn({
    channel,
    routeSessionKey,
    storePath: ":memory:",
    ctxPayload: finalizeInboundContext({ SessionKey: sessionKey, Provider: channel }),
    recordInboundSession: async () => {},
    runDispatch: async () => {
      const result = { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
      if (phase === "early-reset-no-note" || phase === "early-restart-no-note") {
        throwIfDispatchInterrupted(
          phase === "early-reset-no-note"
            ? createAgentRunDirectAbortError("reset")
            : createAgentRunRestartAbortError(),
        );
      }
      if (phase === "early-reset") {
        noteDispatchProcessedOutcome({ outcome: "skipped", reason: "reply_operation_aborted" });
        throwIfDispatchInterrupted(createAgentRunDirectAbortError("reset"));
      }
      if (phase === "refused" || phase === "refusal-thrown") {
        const { dispatchInboundMessageWithBufferedDispatcher } =
          await import("../../../../src/auto-reply/dispatch.js");
        const ctx = finalizeInboundContext({
          SessionKey: phase === "refusal-thrown" ? undefined : sessionKey,
          Provider: channel,
          Surface: channel,
          ChatType: "direct",
          SenderId: "sender",
          Body: "Synthetic request",
        });
        if (phase === "refused") {
          bindRequesterProfile(ctx, {
            id: "synthetic-profile",
            displayName: null,
            operatorAuthority: { state: "denied", refusal: "role-denies" },
            isCurrent: () => true,
          });
        }
        return dispatchInboundMessageWithBufferedDispatcher({
          ctx,
          cfg: {},
          dispatcherOptions: {
            deliver: async () => {
              await deliverTestPayload(channel);
            },
          },
          ...(phase === "refusal-thrown"
            ? {
                replyResolver: async () => {
                  throw new OperatorRefusalError("role-denies");
                },
              }
            : {}),
        });
      }
      const lifecycle = createDiagnosticMessageLifecycle({
        enabled: true,
        channel,
        sessionKey,
        source: "dispatch",
        trackSessionState: Boolean(sessionKey),
      });
      if (phase === "recovered") {
        let attempts = 0;
        return runWithSessionInitConflictRetry(
          async () => {
            lifecycle.markProcessing();
            if (++attempts === 1) {
              lifecycle.markProcessed("error", { error: "init conflict", reason: "conflict" });
              lifecycle.markIdle();
              noteDispatchProcessedOutcome({ outcome: "error", reason: "conflict" });
              throw new ReplySessionInitConflictError(routeSessionKey);
            }
            await deliverTestPayload(channel);
            lifecycle.markProcessed("completed");
            lifecycle.markIdle();
            noteDispatchProcessedOutcome({ outcome: "completed" });
            return result;
          },
          { retryDelaysMs: [0], sleep: async () => {} },
        );
      }
      lifecycle.markProcessing();
      if (
        phase === "partial-after-error" ||
        phase === "deferred-after-error" ||
        phase === "settled-send-after-error" ||
        phase === "chunk-failure" ||
        phase === "fresh-cleanup-after-error" ||
        phase === "fresh-send-after-error"
      ) {
        const reportFailure = () => {
          const reason = "dispatch_failed";
          noteDispatchProcessedOutcome({ outcome: "error", reason });
          lifecycle.markProcessed("error", { reason, error: "earlier dispatch failure" });
          lifecycle.markIdle();
        };
        if (phase !== "partial-after-error") {
          const { dispatchInboundMessageWithBufferedDispatcher } =
            await import("../../../../src/auto-reply/dispatch.js");
          return dispatchInboundMessageWithBufferedDispatcher({
            ctx: { SessionKey: sessionKey, Provider: channel, ChatType: "direct" },
            cfg: {},
            dispatcherOptions: {
              deliver: async () => ({ visibleReplySent: true }),
              [phase === "deferred-after-error" || phase === "settled-send-after-error"
                ? "onSettled"
                : "onFreshSettledDelivery"]: async () => {
                const failure = new Error("finalization failed");
                if (phase === "chunk-failure") {
                  return await deliverTestPayload(channel, failure, true);
                }
                if (phase === "fresh-send-after-error" || phase === "settled-send-after-error") {
                  return await deliverTestPayload(channel, failure);
                }
                throw failure;
              },
            },
            dispatchReplyFromConfig: async ({ dispatcher }) => {
              dispatcher.sendFinalReply({ text: "synthetic failure", isError: true });
              reportFailure();
              return result;
            },
          });
        }
        reportFailure();
        throw createChannelPartialDeliveryError(new Error("finalization failed"), {
          visibleReplySent: true,
          content: "private preview",
          messageIds: ["partial"],
        });
      }
      if (
        phase === "reset" ||
        phase === "restart" ||
        phase === "settlement-after-skip" ||
        phase === "adapter-abort" ||
        phase === "partial-delivery"
      ) {
        const reason = "reply_operation_aborted";
        noteDispatchProcessedOutcome({ outcome: "skipped", reason });
        lifecycle.markProcessed("skipped", { reason });
        lifecycle.markIdle();
        if (phase === "settlement-after-skip") {
          throw new Error("dispatch failed");
        }
        if (phase === "adapter-abort") {
          throw createAbortError("adapter finalization failed");
        }
        if (phase === "partial-delivery") {
          throw createChannelPartialDeliveryError(new Error("This operation was aborted"), {
            visibleReplySent: true,
            messageIds: ["partial"],
          });
        }
        throwIfDispatchInterrupted(
          phase === "reset"
            ? createAgentRunDirectAbortError("reset")
            : createAgentRunRestartAbortError(),
        );
      }
      if (phase === "reported-error") {
        lifecycle.markProcessed("error", { error: "delivery unavailable" });
        lifecycle.markIdle();
        throw new Error("dispatch failed");
      }
      if (phase === "failed") {
        lifecycle.markIdle("session_refresh");
        throw new Error("dispatch failed");
      }
      if (phase === "resolver") {
        logMessageDispatchStarted({ channel, sessionKey, source: "replyResolver" });
      }
      const early = phase === "early" || phase === "sessionless";
      if (early) {
        await deliverTestPayload(channel);
        await waitForDiagnosticEventsDrained();
      }
      lifecycle.markProcessed("completed");
      lifecycle.markIdle();
      if (phase === "failed-after-processing") {
        throw new Error("dispatch failed");
      }
      if (!early || phase === "sessionless") {
        const sent = await deliverTestPayload(channel);
        return { ...result, sent };
      }
      return result;
    },
  });
  await waitForDiagnosticEventsDrained();
  return turn;
}

function deliverAnnouncement(trace: DiagnosticTraceContext) {
  return runWithExportedDiagnosticTraceContext(trace, () => deliverTestPayload("matrix"));
}

async function deliverTestPayload(id: string, failure?: Error, split = false) {
  const prior = captureActivePluginRegistrySnapshot();
  let sends = 0;
  const outbound = {
    ...createDirectOutboundTestAdapter({ channel: id }),
    ...(failure
      ? {
          ...(split ? { chunker: () => ["Synthetic", "report"], textChunkLimit: 9 } : {}),
          sendText: async () => {
            if (split && ++sends === 1) {
              return { channel: id, messageId: "confirmed-prefix" };
            }
            throw failure;
          },
        }
      : {}),
  };
  const plugin = createOutboundTestPlugin({ id, outbound });
  const payloads = [{ text: "Synthetic report" }];
  try {
    setActivePluginRegistry(createTestRegistry([{ pluginId: id, source: "test", plugin }]));
    return await deliverOutboundPayloadsCore({
      cfg: {},
      channel: id,
      to: "!room:example.test",
      payloads,
      preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
    });
  } finally {
    restoreActivePluginRegistrySnapshot(prior);
  }
}
