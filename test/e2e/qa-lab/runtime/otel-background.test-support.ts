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
import { makeAgentAssistantMessage } from "../../../../src/agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../../../src/agents/test-helpers/provider-model-fixture.js";
import { runUtilityCompletion } from "../../../../src/agents/utility-completion.js";
import { finalizeInboundContext } from "../../../../src/auto-reply/reply/inbound-context.js";
import {
  ReplySessionInitConflictError,
  runWithSessionInitConflictRetry,
} from "../../../../src/auto-reply/reply/session-init-conflict-retry.js";
import { createMessageReceiptFromOutboundResults } from "../../../../src/channels/message/receipt.js";
import type { ChannelPlugin } from "../../../../src/channels/plugins/types.plugin.js";
import { runPreparedChannelTurnCore } from "../../../../src/channels/turn/execution.js";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
  emitInternalDiagnosticEvent,
  emitTrustedDiagnosticEvent,
  runWithCronJobDiagnostics,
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
import {
  logMessageDispatchStarted,
  logMessageProcessed,
} from "../../../../src/logging/diagnostic.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../../../src/plugins/runtime.js";
import { loadBundledPluginFacade } from "../../../../src/test-utils/bundled-plugin-public-surface.js";
import {
  createDirectOutboundTestAdapter,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../../../../src/test-utils/channel-plugins.js";

export {
  runWithDashboardTurnTrace,
  startDiagnosticGatewayHttpSpan,
} from "../../../../src/infra/diagnostic-trace-propagation.js";
export { logMessageDispatchStarted, logMessageProcessed };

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

export async function sendOtelChannelReply(
  channel: string,
  phase:
    | "early"
    | "unreported"
    | "late"
    | "resolver"
    | "sessionless"
    | "untracked"
    | "group"
    | "direct-group"
    | "nested"
    | "after-dispatch"
    | "retry"
    | "observer-retry"
    | "retry-rejected"
    | "terminal-error"
    | "observer-skip"
    | "exhausted"
    | "placeholder"
    | "receipt-only"
    | "partial-receipt"
    | "missing-source"
    | "missing-event"
    | "failed"
    | "unknown"
    | "not-sent"
    | "mixed",
  restart?: {
    when: "record" | "before" | "after" | "attempt" | "settling" | "backoff";
    run: () => void | Promise<void>;
    onBackoff?: () => void | Promise<void>;
  },
) {
  try {
    if (phase === "direct-group") {
      return await sendOtelBufferedReply(channel);
    }
    if (phase === "untracked") {
      await runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () =>
        deliverTestPayload(channel),
      );
      return undefined;
    }
    const routeSessionKey = `agent:main:${channel}:direct:example`;
    const sessionKey = phase === "sessionless" ? undefined : routeSessionKey;
    const ctxPayload =
      phase === "group" || phase === "nested" || phase === "after-dispatch"
        ? bufferedContext(channel, phase === "group")
        : finalizeInboundContext({ SessionKey: sessionKey, Provider: channel });
    return await runPreparedChannelTurnCore(
      {
        channel,
        routeSessionKey,
        storePath: ":memory:",
        ctxPayload,
        admission:
          phase === "observer-retry" || phase === "observer-skip"
            ? { kind: "observeOnly", reason: "broadcast-observer" }
            : undefined,
        recordInboundSession: async () => {
          if (restart?.when === "record") {
            await restart.run();
          }
        },
        runDispatch: async () => {
          const result = { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
          if (
            phase === "retry" ||
            phase === "observer-retry" ||
            phase === "retry-rejected" ||
            phase === "terminal-error" ||
            phase === "exhausted"
          ) {
            let attempts = 0;
            return runWithSessionInitConflictRetry(
              async () => {
                if (++attempts === 1 || phase === "exhausted") {
                  const error =
                    phase === "terminal-error"
                      ? new Error("synthetic terminal failure")
                      : new ReplySessionInitConflictError(routeSessionKey);
                  return await sendOtelBufferedReply(channel, false, {
                    ctxPayload,
                    onSettled: restart?.when === "settling" ? restart.run : undefined,
                    beforeResolver: async () => {
                      if (restart?.when === "attempt") {
                        await restart.run();
                      }
                      logMessageProcessed({
                        channel,
                        sessionKey,
                        outcome: "error",
                        reason: phase === "terminal-error" ? "terminal" : "conflict",
                        error: error.message,
                      });
                      throw error;
                    },
                  });
                }
                if (phase === "retry-rejected") {
                  throw new Error("synthetic preparation failure on retry");
                }
                await sendOtelBufferedReply(channel, false, { ctxPayload });
                return { ...result, attempts };
              },
              {
                retryDelaysMs: [0],
                sleep: async () => {
                  await restart?.onBackoff?.();
                  if (restart?.when === "backoff") {
                    await restart.run();
                  }
                },
              },
            );
          }
          if (phase === "group") {
            await sendOtelBufferedReply(channel, true, { ctxPayload });
            return result;
          }
          if (phase === "nested") {
            await sendOtelBufferedReply(channel, false, {
              onSettled: async () => {
                await deliverTestPayload(channel);
                await sendOtelBufferedReply("slack", false);
              },
              ctxPayload,
            });
            return result;
          }
          if (phase === "after-dispatch") {
            await sendOtelBufferedReply(channel, false, { ctxPayload });
            await sendOtelBufferedReply("slack", false);
            return result;
          }
          if (phase === "resolver") {
            logMessageDispatchStarted({ channel, sessionKey, source: "replyResolver" });
          }
          if (phase === "early" || phase === "sessionless") {
            await deliverTestPayload(channel);
            await waitForDiagnosticEventsDrained();
          }
          if (restart?.when === "before") {
            await restart.run();
          }
          if (phase !== "failed" && phase !== "unreported") {
            logMessageProcessed({ channel, sessionKey, outcome: "completed" });
          }
          if (restart?.when === "after") {
            await waitForDiagnosticEventsDrained();
            await restart.run();
          }
          if (phase === "early") {
            return result;
          }
          const sent = await deliverTestPayload(channel, phase);
          return { ...result, sent };
        },
      },
      { suppressObserveOnlyDispatch: phase !== "observer-retry" },
    );
  } finally {
    await waitForDiagnosticEventsDrained();
  }
}

function bufferedContext(channel: string, group: boolean) {
  return finalizeInboundContext({
    Provider: channel,
    Surface: channel,
    OriginatingChannel: channel,
    NativeChannelId: "example",
    ChatType: group ? "group" : "direct",
    MessageSid: channel + "-message",
    Body: "Synthetic request",
  });
}

export async function dispatchCopiedTurn(store: string) {
  const { runChannelTurn } = await import("../../../../src/channels/turn/run-channel-turn.js");
  const ctxPayload = bufferedContext("discord", false);
  const result = await runChannelTurn({
    channel: "discord",
    raw: {},
    adapter: {
      ingest: () => ({ id: "example", rawText: "Synthetic request" }),
      resolveTurn: () => ({
        channel: "discord",
        route: {
          agentId: "main",
          sessionKey: "agent:main:discord:direct:example",
          dmScope: "per-channel-peer",
        },
        cfg: { session: { store } },
        ctxPayload,
        runDispatchLifecycle: { turnAdoptionLifecycle: undefined, onDispatchSkipped: () => {} },
        runDispatch: () => sendOtelBufferedReply("discord", false, { ctxPayload }),
      }),
    },
  });
  await waitForDiagnosticEventsDrained();
  return result;
}

export async function dispatchEarlyOutcome(mode: "database" | "operator" | "skip") {
  const { dispatchInboundMessageWithBufferedDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  const { createAgentDatabaseInspectionRefusal, recordAgentDatabaseAdmissions } =
    await import("../../../../src/state/agent-database-admission.js");
  const channel = mode === "skip" ? "qqbot" : "discord";
  const ctx = bufferedContext(channel, mode === "skip");
  if (mode === "operator") {
    const { bindRequesterProfile } =
      await import("../../../../src/auto-reply/requester-profile.js");
    bindRequesterProfile(ctx, {
      id: "synthetic",
      displayName: null,
      isCurrent: () => true,
      operatorAuthority: { state: "denied", refusal: "role-denies" },
    });
  }
  if (mode === "database") {
    recordAgentDatabaseAdmissions([
      createAgentDatabaseInspectionRefusal({
        agentId: "main",
        paths: [],
        reason: "private synthetic refusal",
      }),
    ]);
  }
  try {
    return await dispatchInboundMessageWithBufferedDispatcher({
      ctx,
      cfg: { channels: { qqbot: { groupSenderAllowFrom: [] } } },
      dispatcherOptions: {
        deliver: async () => {
          await deliverTestPayload(channel);
        },
      },
    });
  } finally {
    if (mode === "database") {
      recordAgentDatabaseAdmissions([]);
    }
    await waitForDiagnosticEventsDrained();
  }
}

export async function rejectPlainDispatchSetup(error: Error) {
  const { dispatchInboundMessageWithDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  return dispatchInboundMessageWithDispatcher({
    cfg: {},
    ctx: bufferedContext("discord", false),
    dispatcherOptions: {
      get deliver(): never {
        throw error;
      },
    },
  });
}

export async function dispatchWithoutDiagnostics() {
  const { dispatchInboundMessageWithBufferedDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  const { dispatchAssembledChannelTurn } =
    await import("../../../../src/channels/turn/lifecycle.js");
  const cfg = { diagnostics: { enabled: false } };
  const result = { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
  await dispatchAssembledChannelTurn({
    cfg,
    channel: "discord",
    agentId: "main",
    routeSessionKey: "agent:main:discord:direct:example",
    storePath: ":memory:",
    ctxPayload: bufferedContext("discord", false),
    recordInboundSession: async () => {},
    dispatchReplyWithBufferedBlockDispatcher: async () => result,
    delivery: { deliver: async () => {} },
  });
  return dispatchInboundMessageWithBufferedDispatcher({
    cfg,
    ctx: bufferedContext("discord", false),
    dispatcherOptions: { deliver: async () => {} },
    dispatchReplyFromConfig: async () => result,
  });
}

export async function sendOtelBufferedReply(
  channel: string,
  group = true,
  {
    onSettled,
    ctxPayload = bufferedContext(channel, group),
    beforeResolver,
    onAdopted,
  }: {
    onSettled?: () => void | Promise<void>;
    ctxPayload?: Parameters<typeof runPreparedChannelTurnCore>[0]["ctxPayload"];
    beforeResolver?: (agentId: string | undefined) => Promise<void>;
    onAdopted?: () => Promise<void>;
  } = {},
) {
  const { dispatchInboundMessageWithBufferedDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  return await dispatchInboundMessageWithBufferedDispatcher({
    cfg: {
      agents: { entries: { alice: {}, bob: {} } },
      broadcast: group
        ? { strategy: "sequential", [channel + ":example"]: ["alice", "bob"] }
        : undefined,
    },
    ctx: ctxPayload,
    replyOptions: onAdopted ? { turnAdoptionLifecycle: { onAdopted } } : undefined,
    dispatcherOptions: {
      deliver: async () => {
        if (!onSettled) {
          await deliverTestPayload(channel);
        }
      },
      onSettled,
    },
    dispatchReplyFromConfig: async ({ ctx, dispatcher }) => {
      if (beforeResolver) {
        await beforeResolver(ctx.AgentId);
      }
      logMessageDispatchStarted({ channel, sessionKey: ctx.SessionKey, source: "replyResolver" });
      dispatcher.sendFinalReply({ text: "Synthetic reply" });
      logMessageProcessed({
        channel,
        sessionKey: ctx.SessionKey,
        agentId: ctx.AgentId,
        outcome: "completed",
      });
      return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
    },
  });
}

export async function deliverTelegramTestVideo(messageId: string) {
  const prior = captureActivePluginRegistrySnapshot();
  try {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    const payloads = [{ mediaUrl: "https://example.test/video.mp4" }];
    return await deliverOutboundPayloadsCore({
      cfg: {},
      channel: "telegram",
      to: "-1001",
      payloads,
      preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
      deps: { telegram: async () => ({ messageId, chatId: "-1001" }) },
    });
  } finally {
    restoreActivePluginRegistrySnapshot(prior);
    await waitForDiagnosticEventsDrained();
  }
}

export function deliverAnnouncement(trace: DiagnosticTraceContext, outcome?: "failed") {
  return runWithExportedDiagnosticTraceContext(trace, () => deliverTestPayload("matrix", outcome));
}

export async function deliverTestPayload(
  id: string,
  outcome?: Parameters<typeof sendOtelChannelReply>[1],
) {
  const prior = captureActivePluginRegistrySnapshot();
  const outbound = createDirectOutboundTestAdapter({ channel: id });
  if (outcome === "failed") {
    outbound.sendText = async () => {
      throw new Error("send failed");
    };
  } else if (outcome === "unknown") {
    outbound.sendText = async () => ({ channel: id, messageId: "" });
  } else if (outcome === "missing-event") {
    outbound.sendText = async () => ({
      channel: id,
      messageId: "event-1",
      meta: { deliveryUnconfirmed: true },
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ channel: id, messageId: "event-1" }],
      }),
    });
  } else if (
    outcome === "placeholder" ||
    outcome === "receipt-only" ||
    outcome === "partial-receipt" ||
    outcome === "missing-source"
  ) {
    const ids = {
      placeholder: [],
      "receipt-only": ["event-1"],
      "partial-receipt": ["event-1", "unknown"],
      "missing-source": ["event-1", ""],
    }[outcome];
    outbound.sendText = async () => ({
      channel: id,
      messageId: "unknown",
      receipt: createMessageReceiptFromOutboundResults({
        results: ids.map((messageId) => ({ channel: id, messageId })),
      }),
    });
  } else if (outcome === "not-sent") {
    outbound.sendText = async () => ({ channel: id, messageId: "", outcome: "not_sent" });
  } else if (outcome === "mixed") {
    outbound.chunker = (text) => [text.slice(0, 4), text.slice(4)];
    outbound.textChunkLimit = 4;
    let sent = false;
    outbound.sendText = async () => {
      if (sent) {
        return { channel: id, messageId: "" };
      }
      sent = true;
      return { channel: id, messageId: "msg-test" };
    };
  }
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
