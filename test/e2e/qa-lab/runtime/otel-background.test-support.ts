import {
  createAiTransportHost,
  createApiRegistry,
  createLlmRuntime,
  runWithAiTransportHost,
} from "@openclaw/ai";
import { expect, vi } from "vitest";
import { ensureCustomApiRegistered } from "../../../../src/agents/custom-api-registry.js";
import { runHostPreparedIsolatedCompletion } from "../../../../src/agents/host-prepared-isolated-completion.js";
import { observeIsolatedCompletionUsage } from "../../../../src/agents/isolated-completion-diagnostics.js";
import { makeAgentAssistantMessage } from "../../../../src/agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../../../src/agents/test-helpers/provider-model-fixture.js";
import { runUtilityCompletion } from "../../../../src/agents/utility-completion.js";
import { finalizeInboundContext } from "../../../../src/auto-reply/reply/inbound-context.js";
import { runPreparedChannelTurn } from "../../../../src/channels/turn/execution.js";
import {
  emitInternalDiagnosticEvent,
  emitTrustedDiagnosticEvent,
  runWithCronJobDiagnostics,
  waitForDiagnosticEventsDrained,
} from "../../../../src/infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticSpanParent,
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
import {
  createDirectOutboundTestAdapter,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../../../../src/test-utils/channel-plugins.js";

export { createGatewayStartupTrace } from "../../../../src/gateway/server-startup-trace.js";
export {
  captureCronNoticeTrace,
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

export async function sendGroupOtelReplies(
  mode: "sequential" | "parallel" | "deferred" | "rounds" | "external" | "nested" | "twice",
  operation?: DiagnosticTraceContext,
  beforeBobReply?: () => Promise<void>,
  abortSignal?: AbortSignal,
) {
  const single = mode === "twice" || mode === "rounds";
  const strategy = single || mode === "sequential" ? "sequential" : "parallel";
  const deferred = mode === "deferred" || single;
  const senders: DiagnosticTraceContext[] = [];
  const { dispatchInboundMessageWithBufferedDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  const channel = "discord";
  const ctxPayload = finalizeInboundContext({
    Provider: channel,
    Surface: channel,
    OriginatingChannel: channel,
    NativeChannelId: "example",
    ChatType: "group",
    MessageSid: mode,
    SessionKey: "agent:main:discord:group:example",
    Body: "Synthetic request",
  });
  const aliceQueued = Promise.withResolvers<void>();
  const bobDone = Promise.withResolvers<void>();
  const delivered: string[] = [];
  const dispatch = (agentId?: string) =>
    dispatchInboundMessageWithBufferedDispatcher({
      ctx: agentId
        ? {
            ...ctxPayload,
            AgentId: agentId,
            SessionKey: "agent:" + agentId + ":discord:group:example",
          }
        : ctxPayload,
      cfg: {
        agents: { entries: { alice: {}, bob: {} } },
        broadcast: {
          strategy,
          "discord:example":
            mode === "rounds" ? { agents: ["alice"], maxRounds: 2, maxTurns: 2 } : ["alice", "bob"],
        },
      },
      dispatcherOptions: {
        deliver: async (payload) => {
          delivered.push(payload.text ?? "");
          if (!deferred) {
            await deliverTestPayload(channel);
          }
        },
      },
      dispatchReplyFromConfig: async ({ ctx, dispatcher }) => {
        const lifecycle = createDiagnosticMessageLifecycle({
          enabled: true,
          channel,
          agentId: ctx.AgentId,
          sessionKey: ctx.SessionKey,
          source: "dispatch",
          trackSessionState: true,
        });
        lifecycle.markProcessing();
        if (strategy === "parallel" && ctx.AgentId === "alice") {
          aliceQueued.resolve();
          await bobDone.promise;
        } else if (strategy === "parallel") {
          await aliceQueued.promise;
        }
        try {
          if (ctx.AgentId === "bob") {
            await beforeBobReply?.();
          }
          const queuedFinal = dispatcher.sendFinalReply({ text: ctx.AgentId });
          await dispatcher.waitForIdle();
          const sender = getActiveDiagnosticTraceContext();
          if (deferred && sender) {
            senders.push(sender);
          }
          lifecycle.markProcessed("completed");
          return { queuedFinal, counts: dispatcher.getQueuedCounts() };
        } finally {
          lifecycle.markIdle();
          bobDone.resolve();
        }
      },
    });
  const prepared = <T>(runDispatch: () => Promise<T>) =>
    runPreparedChannelTurn({
      channel,
      routeSessionKey: "agent:main:discord:group:example",
      storePath: ":memory:",
      ctxPayload,
      recordInboundSession: async () => {},
      runDispatch,
    });
  if (mode === "external" || mode === "nested" || mode === "twice") {
    const { runGroupThread } = await import("../../../../src/auto-reply/group-thread.js");
    const group = () =>
      runGroupThread({
        cfg: {},
        channel,
        peerId: "example",
        messageId: mode,
        text: "hello",
        abortSignal,
        group: {
          agents: single ? ["alice"] : ["alice", "bob"],
          unknownAgentIds: [],
          qualified: true,
          configuredAgentCount: single ? 1 : 2,
          mentionGating: false,
          maxRounds: 1,
          maxTurns: 2,
          strategy,
        },
        runTurn: async ({ agentId }) => {
          if (mode === "external") {
            await dispatch(agentId);
            return;
          }
          const start = () => prepared(() => dispatch(agentId));
          await (operation ? runWithDiagnosticSpanParent(operation, "01", start) : start());
          if (mode === "twice") {
            await start();
          }
        },
      });
    if (mode !== "external") {
      await group();
    } else {
      await prepared(async () => {
        await group();
        return { queuedFinal: true, counts: { tool: 0, block: 0, final: 2 } };
      });
    }
  } else {
    await prepared(() =>
      operation ? runWithDiagnosticSpanParent(operation, "01", dispatch) : dispatch(),
    );
  }
  for (const sender of senders) {
    await runWithExportedDiagnosticTraceContext(sender, () => deliverTestPayload(channel));
  }
  await waitForDiagnosticEventsDrained();
  return delivered;
}

export async function dispatchWithBindingRefresh(
  store: string,
  mode:
    | "cancel-after-refresh"
    | "exhausted"
    | "cancel-preparation"
    | "failed-preparation"
    | "return-preparation"
    | "failed-activity",
  touched: () => void,
) {
  const { dispatchInboundMessageWithBufferedDispatcher } =
    await import("../../../../src/auto-reply/dispatch.js");
  const { registerSessionBindingAdapterV2, unregisterSessionBindingAdapter } =
    await import("../../../../src/infra/outbound/session-binding-service.js");
  const { createPluginBindingRecord } =
    await import("../../../../src/auto-reply/reply/conversation-binding.test-fixtures.js");
  const conversation = {
    channel: "discord",
    accountId: "default",
    conversationId: "channel:activity",
  };
  let attempt = 0;
  let readsAfterTouch = 0;
  const controller = new AbortController();
  const resolve = () =>
    createPluginBindingRecord({
      conversation,
      bindingId: "binding-" + Math.min(attempt, mode === "exhausted" ? 2 : 1),
      targetSessionKey: "plugin-binding:test:activity",
      pluginId: "test-binding",
      pluginRoot: "test-plugin",
    });
  const adapter = {
    ...conversation,
    version: 2 as const,
    assertCurrent() {},
    resolveByConversation: resolve,
    resolveByConversationAsync: async () => {
      if (attempt === 1 && ++readsAfterTouch === 2) {
        if (mode === "cancel-preparation") {
          controller.abort(new Error("preparation cancelled"));
          controller.signal.throwIfAborted();
        } else if (mode === "failed-preparation") {
          throw new Error("preparation failed");
        } else if (mode === "return-preparation") {
          controller.abort();
        }
      }
      return resolve();
    },
    inspectByConversationAsync: async () => resolve(),
    inspectByConversationsAsync: async (refs: readonly unknown[]) => ({
      bindings: refs.map(resolve),
      assertCurrent() {},
    }),
    listBySession: () => [],
    listBySessionAsync: async () => [],
    touchAsync: async () => {
      attempt++;
      touched();
      if (mode === "failed-activity") {
        throw new Error("activity failed");
      }
      if (attempt === 2 && mode === "cancel-after-refresh") {
        controller.abort();
      }
    },
  };
  registerSessionBindingAdapterV2(adapter);
  try {
    return await runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () =>
      dispatchInboundMessageWithBufferedDispatcher({
        ctx: finalizeInboundContext({
          Provider: "discord",
          Surface: "discord",
          To: "channel:activity",
          SessionKey: "agent:main:discord:channel:activity",
          MessageSid: "refresh-" + mode,
          Body: "hello",
        }),
        cfg: { session: { store } },
        replyOptions: { abortSignal: controller.signal },
        dispatcherOptions: { deliver: async () => {} },
        replyResolver: async () => {
          throw new Error("unexpected resolver");
        },
      }),
    );
  } finally {
    unregisterSessionBindingAdapter({ ...conversation, adapter });
    await waitForDiagnosticEventsDrained();
  }
}

export async function sendOtelChannelReply(
  channel: string,
  phase:
    | "early"
    | "late"
    | "deferred"
    | "unqueued"
    | "resolver"
    | "untracked"
    | "reject-prepared"
    | "return-prepared"
    | "failed"
    | "unknown",
  startedAtMs?: number,
) {
  const sessionKey = "agent:main:" + channel + ":direct:test";
  let sender: DiagnosticTraceContext | undefined;
  try {
    await runPreparedChannelTurn({
      channel,
      routeSessionKey: sessionKey,
      storePath: ":memory:",
      ctxPayload: finalizeInboundContext({ SessionKey: sessionKey, Provider: channel }),
      recordInboundSession: async () => {},
      runDispatch: async () => {
        const lifecycle = createDiagnosticMessageLifecycle({
          enabled: phase !== "untracked",
          channel,
          startedAtMs,
          sessionKey,
          source: "dispatch",
          trackSessionState: phase !== "unqueued",
        });
        lifecycle.markProcessing();
        if (phase === "reject-prepared" || phase === "return-prepared") {
          lifecycle.markIdle();
          if (phase === "reject-prepared") {
            throw new Error("prepared dispatch rejected");
          }
          return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
        }
        if (phase === "resolver") {
          logMessageDispatchStarted({ channel, sessionKey, source: "replyResolver" });
        }
        if (phase === "early" || phase === "resolver") {
          await deliverTestPayload(channel);
          await waitForDiagnosticEventsDrained();
        }
        if (phase === "unqueued") {
          using clock = vi.spyOn(Date, "now");
          clock.mockReturnValue(Date.now());
          lifecycle.markProcessed("completed");
        } else {
          lifecycle.markProcessed("completed");
        }
        lifecycle.markIdle();
        if (phase === "deferred") {
          sender = getActiveDiagnosticTraceContext();
        } else if (phase !== "early" && phase !== "resolver") {
          await deliverTestPayload(channel, phase);
        }
        return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
      },
    });
    if (phase === "deferred") {
      await waitForDiagnosticEventsDrained();
      await runWithExportedDiagnosticTraceContext(sender, () => deliverTestPayload(channel));
    }
  } finally {
    await waitForDiagnosticEventsDrained();
  }
}

function deliverAnnouncement(trace: DiagnosticTraceContext) {
  return runWithExportedDiagnosticTraceContext(trace, () => deliverTestPayload("matrix"));
}

async function deliverTestPayload(id: string, phase?: Parameters<typeof sendOtelChannelReply>[1]) {
  const prior = captureActivePluginRegistrySnapshot();
  const outbound = createDirectOutboundTestAdapter({ channel: id });
  if (phase === "failed") {
    outbound.sendText = async () => {
      throw new Error("send failed");
    };
  } else if (phase === "unknown") {
    outbound.sendText = async () => ({ channel: id, messageId: "" });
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
