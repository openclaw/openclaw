// oxfmt-ignore
import { channelTurnMocks } from "./run-channel-turn.test-support.js";
import { createServer } from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { ReplyDispatchRun } from "../../auto-reply/get-reply-options.types.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { createBlockReplyPipeline } from "../../auto-reply/reply/block-reply-pipeline.js";
import { resolveEffectiveBlockStreamingConfig } from "../../auto-reply/reply/block-streaming.js";
import type { DispatchReplyWithBufferedBlockDispatcher } from "../../auto-reply/reply/provider-dispatcher.types.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import { createPluginRuntimeStore } from "../../plugin-sdk/runtime-store.js";
import { createPluginRuntimeMock } from "../../plugin-sdk/test-helpers/plugin-runtime-mock.js";
import type { HookRunner } from "../../plugins/hooks.js";
import { pluginInstanceInvocation } from "../../plugins/plugin-instance-invocation.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { createRuntimeChannel } from "../../plugins/runtime/runtime-channel.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { createSuiteTempRootTracker } from "../../test-helpers/temp-dir.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { expectNoCalls } from "../../test-utils/mock-call-assertions.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import type { ChannelPlugin } from "../plugins/types.plugin.js";
import {
  readAgentRunTerminalOutcome,
  recordAgentRunTerminalOutcome,
} from "./agent-run-terminal-outcome.js";
import { createChannelPartialDeliveryError } from "./delivery-result.js";
import { hasVisibleChannelTurnDispatch } from "./dispatch-result.js";
import { dispatchAssembledChannelTurn, dispatchRoutedChannelTurn } from "./lifecycle.js";
import {
  createCtx,
  createDispatch,
  createDirectDeliveryDispatch,
  createDispatcherBackedDispatch,
  createDurableSendResult,
  createRecordInboundSession,
  createDeliveryResultCapture,
  type DurableSendRequest,
  type DurableSupportRequest,
  expectDispatched,
  expectNonVisibleFinalReceipt,
} from "./run-channel-turn.delivery.test-helpers.js";
import {
  assembledTurn,
  expectMessagesSent,
  finalDispatch,
  finalInfo,
  reply,
  resetTurnLogger,
  resetTurnState,
} from "./turn-state.test-support.js";
import type {
  AssembledChannelTurn,
  ChannelDeliveryInfo,
  ChannelTurnDeliveryAdapter,
  ChannelTurnPlan,
} from "./types.js";

const settlePendingFinalDelivery = vi.hoisted(() =>
  vi.fn(async (_completion: unknown, state: string) => ({ state })),
);

vi.mock("../../infra/outbound/delivery-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/outbound/delivery-completion.js")>()),
  settlePendingFinalDelivery,
}));

const {
  resolveOutboundDurableFinalDeliverySupport,
  sendDurableMessageBatch,
  dispatchReplyWithRoutedChannelDispatcherCore,
  emitMessageSent,
  getGlobalHookRunner,
  createMessageSentEmitter,
} = channelTurnMocks;

const tempDirs = createSuiteTempRootTracker({ prefix: "openclaw-channel-turn-delivery-" });
const { mattermostPlugin } = await loadBundledPluginFacade<{ mattermostPlugin: ChannelPlugin }>({
  pluginId: "mattermost",
  artifactBasename: "channel-plugin-api.js",
});
let storePath: string;

function runAssembled(
  overrides: Partial<AssembledChannelTurn>,
  dispatch = dispatchAssembledChannelTurn,
) {
  return dispatch(
    assembledTurn(storePath, {
      channel: "telegram",
      accountId: "acct",
      ctxPayload: createCtx({ To: "123", OriginatingTo: "123" }),
      delivery: { deliver: vi.fn(), durable: { replyToMode: "first" } },
      ...overrides,
    }),
  );
}

function messageSending(handler: HookRunner["runMessageSending"] = async () => undefined) {
  const runMessageSending = vi.fn(handler);
  getGlobalHookRunner.mockReturnValue({
    hasHooks: (name: string) => name === "message_sending",
    runMessageSending,
  });
  return runMessageSending;
}

function runRouted(
  delivery: ChannelTurnDeliveryAdapter,
  ctx: Parameters<typeof createCtx>[0] = {},
  overrides: Partial<Pick<ChannelTurnPlan, "channel" | "accountId" | "route">> = {},
) {
  const channel = overrides.channel ?? "telegram";
  return dispatchRoutedChannelTurn({
    cfg: {},
    channel,
    route: { agentId: "main", sessionKey: `agent:main:${channel}:peer` },
    ctxPayload: createCtx({ Surface: channel, ...ctx }),
    delivery,
    ...overrides,
  });
}

describe("channel turn delivery", () => {
  beforeAll(() => tempDirs.setup());
  afterAll(() => tempDirs.cleanup());
  beforeEach(async () => {
    storePath = path.join(await tempDirs.make(), "sessions.json");
    resetTurnState();
    dispatchReplyWithRoutedChannelDispatcherCore.mockImplementation(createDispatch());
    resolveOutboundDurableFinalDeliverySupport.mockResolvedValue({ ok: true });
  });
  afterEach(resetTurnLogger);

  it.each(["provider", "replacement", "fresh-blocks"] as const)(
    "posts tool progress through Mattermost HTTP in the original channel owner when %s queues the reply",
    async (sender) => {
      const registry = createEmptyPluginRegistry();
      const record = createPluginRecord({ id: "mattermost" });
      registry.plugins.push(record);
      const channel = new PluginInstance("mattermost", { record, registry });
      const provider = new PluginInstance(sender === "replacement" ? "mattermost" : "provider");
      const runtime = createPluginRuntimeStore<PluginRuntime>({
        pluginId: "mattermost",
        errorMessage: "Mattermost runtime not initialized",
      });
      const originalRuntime = createPluginRuntimeMock();
      const replacementRuntime = createPluginRuntimeMock();
      const requests: Record<"method" | "path" | "body", unknown>[] = [];
      const channelId = "cccccccccccccccccccccccccc";
      const postId = "pppppppppppppppppppppppppp";
      const server = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              requests.push({
                method: request.method,
                path: request.url,
                body: JSON.parse(Buffer.concat(chunks).toString()),
              });
              response.writeHead(201, { "content-type": "application/json" });
              response.end(JSON.stringify({ id: postId, channel_id: channelId }));
            });
          }),
      });
      const cfg = {
        channels: {
          mattermost: {
            baseUrl: `http://127.0.0.1:${server.claim.port}`,
            botToken: "synthetic-channel-reply-owner",
            network: { dangerouslyAllowPrivateNetwork: true },
            streaming: {
              mode: "off" as const,
              block: { enabled: true, coalesce: { minChars: 1, idleMs: 300 } },
            },
          },
        },
      };
      const onError = vi.fn();
      channel.run(() => runtime.setRuntime(originalRuntime));
      if (sender === "replacement") {
        provider.run(() => runtime.setRuntime(replacementRuntime));
      }
      try {
        const sendText = mattermostPlugin.outbound?.sendText;
        if (!sendText) {
          throw new Error("Mattermost text transport is unavailable");
        }
        const turn = {
          cfg,
          agentId: "main",
          storePath,
          recordInboundSession: createRecordInboundSession(),
          channel: "mattermost",
          routeSessionKey: `agent:main:mattermost:channel:${channelId}`,
          ctxPayload: createCtx({
            Surface: "mattermost",
            To: channelId,
            OriginatingTo: channelId,
          }),
          delivery: {
            deliver: async (payload) => {
              const result = await sendText({
                cfg,
                to: `channel:${channelId}`,
                text: payload.text ?? "",
                accountId: "default",
              });
              return {
                visibleReplySent: true,
                messageIds: [result.messageId],
                receipt: result.receipt,
              };
            },
            onError,
          },
          dispatchReplyWithBufferedBlockDispatcher: async (params) => {
            const dispatcher = createReplyDispatcher(params.dispatcherOptions);
            if (sender === "fresh-blocks") {
              const { coalescing } = resolveEffectiveBlockStreamingConfig({
                cfg,
                provider: "mattermost",
                accountId: "default",
              });
              if (!coalescing) {
                throw new Error("Mattermost block coalescing is unavailable");
              }
              const blocks = createBlockReplyPipeline({
                coalescing,
                timeoutMs: 1_000,
                onBlockReply: (payload) => {
                  dispatcher.sendBlockReply(payload);
                },
              });
              try {
                for (const paragraph of [
                  "Checking the file.",
                  "Found the issue.",
                  "Applying the fix.",
                ]) {
                  await provider.run(async () => {
                    blocks.enqueue({ text: paragraph });
                    await blocks.flush({ force: false });
                    dispatcher.sendToolResult({ text: "tool progress" });
                    await dispatcher.waitForIdle();
                  });
                }
                expect(
                  requests.map((request) => (request.body as { message: string }).message),
                ).toEqual([
                  "Checking the file.",
                  "tool progress",
                  "Found the issue.",
                  "tool progress",
                  "Applying the fix.",
                  "tool progress",
                ]);
                provider.run(() => dispatcher.sendFinalReply({ text: "Finished." }));
              } finally {
                blocks.stop();
              }
            } else {
              provider.run(() => dispatcher.sendToolResult({ text: "tool progress" }));
            }
            dispatcher.markComplete();
            const settledReceipt = (await dispatcher.waitForIdle()) || undefined;
            return {
              queuedFinal: sender === "fresh-blocks",
              counts:
                sender === "fresh-blocks"
                  ? { tool: 3, block: 3, final: 1 }
                  : { tool: 1, block: 0, final: 0 },
              settledReceipt,
            };
          },
        } satisfies Parameters<typeof dispatchAssembledChannelTurn>[0];
        await channel.run(() =>
          createRuntimeChannel().inbound.run({
            channel: "mattermost",
            raw: { id: "fresh-message", text: "question" },
            adapter: {
              ingest: (raw) => ({ id: raw.id, rawText: raw.text, raw }),
              resolveTurn: () => turn,
            },
          }),
        );
        expect(onError).not.toHaveBeenCalled();
        expect(requests).toEqual(
          (sender === "fresh-blocks"
            ? [
                "Checking the file.",
                "tool progress",
                "Found the issue.",
                "tool progress",
                "Applying the fix.",
                "tool progress",
                "Finished.",
              ]
            : ["tool progress"]
          ).map((message) => ({
            method: "POST",
            path: "/api/v4/posts",
            body: { channel_id: channelId, message },
          })),
        );
        expect(originalRuntime.channel.activity.record).toHaveBeenCalledTimes(requests.length);
        expect(replacementRuntime.channel.activity.record).not.toHaveBeenCalled();
      } finally {
        await channel.dispose();
        await provider.dispose();
        server.listener.closeAllConnections();
        await server.releaseListener();
        await server.claim.release();
      }
    },
  );

  it.each(["direct", "retained-facade"] as const)(
    "rejects stale delivery from %s",
    async (entry) => {
      const registry = createEmptyPluginRegistry();
      const record = createPluginRecord({ id: "mattermost" });
      registry.plugins.push(record);
      const channel = new PluginInstance("mattermost", { record, registry });
      const replacement = new PluginInstance("mattermost");
      const deliver = vi.fn(async () => {});
      let retainedDelivery:
        | Parameters<DispatchReplyWithBufferedBlockDispatcher>[0]["dispatcherOptions"]["deliver"]
        | undefined;
      try {
        await channel.run(() =>
          runAssembled(
            {
              delivery: { deliver },
              dispatchReplyWithBufferedBlockDispatcher: async (params) => {
                retainedDelivery = params.dispatcherOptions.deliver;
                return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
              },
            },
            entry === "direct"
              ? dispatchAssembledChannelTurn
              : createRuntimeChannel().inbound.dispatchReply,
          ),
        );
        if (!retainedDelivery) {
          throw new Error("delivery was not retained");
        }
        expect(channel.hasRetainedConsumers).toBe(false);
        if (entry === "retained-facade") {
          await expect(
            replacement.run(() => retainedDelivery!({ text: "late tool" }, { kind: "tool" })),
          ).rejects.toThrow("Plugin mattermost consumer is closed");
        }
        await channel.dispose();
        await expect(
          replacement.run(() => retainedDelivery!({ text: "late tool" }, { kind: "tool" })),
        ).rejects.toThrow(
          entry === "direct"
            ? "Plugin mattermost was reloaded or disabled"
            : "Plugin mattermost consumer is closed",
        );
        expect(deliver).not.toHaveBeenCalled();
      } finally {
        await channel.dispose();
        await replacement.dispose();
      }
    },
  );

  it("preserves prepared payload custody and literals through preparation and message hooks", async () => {
    const order: string[] = [];
    const completion = {
      deliveryId: "delivery-1",
      intentId: "intent-1",
      sessionId: "session-1",
      sessionKey: "agent:main:telegram:peer",
      storePath,
    };
    const source = setReplyPayloadMetadata(
      { text: "reply [[reply_to:literal]]" },
      { pendingFinalDeliveryCompletion: completion },
    );
    dispatchReplyWithRoutedChannelDispatcherCore.mockImplementationOnce(async (params) => {
      const [plan] = createStructuredOutboundPayloadPlan([source]);
      if (!plan || !params.dispatcherOptions.deliverPrepared) {
        throw new Error("expected prepared delivery");
      }
      await params.dispatcherOptions.deliverPrepared({ ...plan, sourceIndex: 7 }, finalInfo);
      return finalDispatch();
    });
    const runMessageSending = messageSending(async ({ content }) => ({
      content: content + " + hook",
    }));
    const entered = createDeferred();
    const pending = createDeferred();
    settlePendingFinalDelivery.mockImplementationOnce(async (_completion, state: string) => {
      order.push(state);
      return { state };
    });
    const deliver = vi.fn();
    const deliverPrepared = vi.fn(async (plan: OutboundPayloadPlan, info: ChannelDeliveryInfo) => {
      expect(getReplyPayloadMetadata(plan.payload)?.pendingFinalDeliveryCompletion).toEqual(
        completion,
      );
      expect("onPlatformSendDispatch" in info).toBe(false);
      expect(plan).toMatchObject({
        sourceIndex: 7,
        parts: { text: "reply [[reply_to:literal]] + prepared + hook" },
      });
      expect(plan.payload.replyToId).toBeUndefined();
      order.push("accepted");
      entered.resolve();
      await pending.promise;
      return { messageIds: ["direct-1"], visibleReplySent: true };
    });
    const turn = runRouted(
      {
        preparePayload: async (payload) => ({ ...payload, text: payload.text + " + prepared" }),
        deliver,
        deliverPrepared,
      },
      { OriginatingTo: "chat-1", ReplyToId: "source-1", MessageThreadId: 42 },
      { accountId: "acct" },
    );
    try {
      await Promise.race([entered.promise, turn]);
      expect(order).toEqual(["unknown", "accepted"]);
    } finally {
      pending.resolve();
      await turn;
    }
    expect(deliverPrepared).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
    expect(runMessageSending).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "reply [[reply_to:literal]] + prepared",
        replyToId: "source-1",
        threadId: 42,
      }),
      expect.objectContaining({
        channelId: "telegram",
        accountId: "acct",
        conversationId: "chat-1",
        sessionKey: completion.sessionKey,
      }),
    );
    const custody = { kind: "pending-final", ...completion };
    expect(settlePendingFinalDelivery.mock.calls).toEqual([
      [custody, "unknown", ["prepared", "queued"]],
      [custody, "delivered", undefined, undefined],
    ]);
  });

  it.each([
    { deferred: true, visibleReplySent: false },
    { deferred: false, visibleReplySent: true },
  ])(
    "keeps identityless provider completion pending ($deferred, $visibleReplySent)",
    async ({ deferred, visibleReplySent }) => {
      const completion = {
        deliveryId: "ambiguous-delivery",
        intentId: "ambiguous-intent",
        sessionId: "session-1",
        sessionKey: "agent:main:discord:peer",
        storePath,
      };
      dispatchReplyWithRoutedChannelDispatcherCore.mockImplementationOnce(
        createDispatch(
          [],
          setReplyPayloadMetadata(
            { text: "reply" },
            { pendingFinalDeliveryCompletion: completion },
          ),
        ),
      );
      const onDelivered = vi.fn();
      const pending = {
        visibleReplySent,
        suppression: { reason: "adapter_returned_no_identity" as const },
      };
      await runRouted(
        {
          deliverWithProviderMessageSending: async (_payload, info) => {
            await info.onPlatformSendDispatch();
            return deferred ? { ...pending, finalization: Promise.resolve(pending) } : pending;
          },
          observeMessageSent: true,
          onDelivered,
        },
        { OriginatingTo: "channel:123" },
        { channel: "discord" },
      );
      const custody = { kind: "pending-final", ...completion };
      const channelSettlement = [custody, "unknown", undefined, undefined];
      const dispatcherSettlement = [custody, "unknown", ["queued"], undefined];
      expect(settlePendingFinalDelivery.mock.calls).toEqual([
        [custody, "unknown", ["prepared", "queued"]],
        ...(deferred
          ? [dispatcherSettlement, channelSettlement]
          : [channelSettlement, dispatcherSettlement]),
      ]);
      expectNoCalls(onDelivered, emitMessageSent);
    },
  );

  it("does not let message hooks resurrect payloads suppressed during preparation", async () => {
    const runMessageSending = messageSending(async () => ({ content: "resurrected" }));
    const durable = vi.fn(),
      deliver = vi.fn(),
      onDelivered = vi.fn();
    const result = await runRouted(
      { preparePayload: () => null, durable, deliver, onDelivered },
      { OriginatingTo: "chat-1" },
      { channel: "whatsapp" },
    );
    expectNoCalls(runMessageSending, durable, deliver);
    expect(onDelivered).toHaveBeenCalledWith(reply, finalInfo, {
      visibleReplySent: false,
      suppression: { reason: "no_visible_payload" },
    });
    expectDispatched(result);
    expectNonVisibleFinalReceipt(result.dispatchResult);
  });

  it("preserves visible siblings and failure outcomes when hooks cancel a media-only final", async () => {
    const runMessageSending = messageSending(async ({ content }) =>
      content ? undefined : { cancel: true, cancelReason: "policy", metadata: { source: "test" } },
    );
    const payload = { mediaUrls: ["media://only"] };
    const dispatch = createDispatcherBackedDispatch(
      () => {},
      () => payload,
      (dispatcher, finalPayload) => {
        dispatcher.sendBlockReply({ text: "deliver me" });
        return dispatcher.sendFinalReply(finalPayload);
      },
    );
    dispatchReplyWithRoutedChannelDispatcherCore.mockImplementationOnce(async (params) =>
      recordAgentRunTerminalOutcome(await dispatch(params), "failed"),
    );
    const deliver = vi.fn(async () => ({ visibleReplySent: true })),
      onDelivered = vi.fn();
    const result = await runRouted(
      { deliver, onDelivered, observeMessageSent: true },
      { OriginatingTo: "chat-1" },
    );
    expect(runMessageSending).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "",
        metadata: expect.objectContaining({ mediaUrls: payload.mediaUrls }),
      }),
      expect.anything(),
    );
    expect(deliver).toHaveBeenCalledExactlyOnceWith({ text: "deliver me" }, { kind: "block" });
    expect(onDelivered).toHaveBeenCalledWith(payload, finalInfo, {
      visibleReplySent: false,
      suppression: {
        reason: "cancelled_by_message_sending_hook",
        cancelReason: "policy",
        metadata: { source: "test" },
      },
    });
    expect(emitMessageSent).toHaveBeenCalledOnce();
    expectDispatched(result);
    expect(hasVisibleChannelTurnDispatch(result.dispatchResult)).toBe(true);
    expect(result.dispatchResult.settledReceipt?.counts.final.deliveredNotVisible).toBe(1);
    expect(readAgentRunTerminalOutcome(result.dispatchResult)).toBe("failed");
  });

  it.each(["cancelled_by_message_sending_hook", "adapter_returned_no_identity"] as const)(
    "settles durable suppression without inventing identity: %s",
    async (reason) => {
      const cancelled = reason === "cancelled_by_message_sending_hook";
      const suppression = {
        reason,
        cancelReason: "policy",
        metadata: { source: "test" },
      } as const;
      sendDurableMessageBatch.mockResolvedValueOnce({
        status: "suppressed",
        results: [],
        receipt: { platformMessageIds: [], parts: [], sentAt: 1 },
        reason: suppression.reason,
        ...(cancelled
          ? {
              payloadOutcomes: [
                {
                  index: 0,
                  status: "suppressed",
                  reason: suppression.reason,
                  hookEffect: {
                    cancelReason: suppression.cancelReason,
                    metadata: suppression.metadata,
                  },
                },
              ],
            }
          : {}),
      });
      const onDelivered = vi.fn();
      const capture = createDeliveryResultCapture();
      dispatchReplyWithRoutedChannelDispatcherCore.mockImplementationOnce(
        cancelled ? capture.dispatch : createDispatcherBackedDispatch(() => {}),
      );
      const result = await runRouted(
        { deliver: vi.fn(), durable: { replyToMode: "first" }, onDelivered },
        { To: "chat-1" },
      );
      expectDispatched(result);
      expectNonVisibleFinalReceipt(result.dispatchResult);
      if (cancelled) {
        const expected = {
          receipt: { platformMessageIds: [], parts: [], sentAt: 1 },
          visibleReplySent: false,
          suppression,
        };
        expect(capture.getResult()).toEqual(expected);
        expect(onDelivered).toHaveBeenCalledWith(reply, finalInfo, expected);
      } else {
        expect(onDelivered).not.toHaveBeenCalled();
        expect(result.dispatchResult.settledReceipt?.hasPendingDelivery).toBe(true);
        expect(hasVisibleChannelTurnDispatch(result.dispatchResult)).toBe(false);
      }
    },
  );

  it("offers a waiting reply's progress-card handoff to a plugin's own deliverer", async () => {
    const adopt = vi.fn(() => true);
    const waitingReply = setReplyPayloadMetadata(
      { text: "Waiting on 2 subagents." },
      { continuationStatus: true, progressContinuation: { adopt, close: () => undefined } },
    );
    dispatchReplyWithRoutedChannelDispatcherCore.mockImplementationOnce(
      createDispatch([], waitingReply),
    );
    const draft = { push: () => undefined, retire: () => undefined };
    const deliver = vi.fn<NonNullable<ChannelTurnDeliveryAdapter["deliver"]>>(
      async (_payload, info) => ({
        visibleReplySent: info.adoptProgressDraft?.(draft) === true,
      }),
    );

    await runRouted({ deliver }, { To: "peer", OriginatingTo: "peer" });

    expect(deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "Waiting on 2 subagents." }),
      expect.objectContaining({ kind: "final", adoptProgressDraft: adopt }),
    );
    expect(adopt).toHaveBeenCalledExactlyOnceWith(draft);
  });

  it("prepares durable payloads while leaving hooks and visible delivery with the durable owner", async () => {
    sendDurableMessageBatch.mockResolvedValueOnce(createDurableSendResult(["tlon-1"]));
    const onDelivered = vi.fn(),
      deliver = vi.fn();
    const runMessageSending = messageSending();
    const capture = createDeliveryResultCapture();
    dispatchReplyWithRoutedChannelDispatcherCore.mockImplementationOnce(capture.dispatch);
    await runRouted(
      {
        deliver,
        durable: (payload) => ({
          replyToMode: "first",
          requiredCapabilities: { text: payload.text?.includes("Generated") === true },
        }),
        preparePayload: (payload) => ({ ...payload, text: payload.text + " Generated" }),
        observeMessageSent: true,
        onDelivered,
      },
      {
        To: "chat/~nec/general",
        OriginatingTo: "chat/~nec/general",
        MessageThreadId: 777,
        ChatType: "group",
        SenderId: "sender-1",
      },
      { channel: "tlon", accountId: "acct" },
    );
    expectNoCalls(deliver, runMessageSending);
    const request: DurableSendRequest = {
      channel: "tlon",
      to: "chat/~nec/general",
      accountId: "acct",
      payloads: [{ text: "reply Generated" }],
      durability: "best_effort",
      replyToMode: "first",
      threadId: 777,
      session: expect.objectContaining({
        key: "agent:main:test:peer",
        agentId: "main",
        requesterAccountId: "acct",
        requesterSenderId: "sender-1",
        conversationType: "group",
        conversationKind: "group",
      }),
    };
    const support: DurableSupportRequest = { channel: "tlon", requirements: { text: true } };
    expect(sendDurableMessageBatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(request),
    );
    expect(resolveOutboundDurableFinalDeliverySupport).toHaveBeenCalledWith(
      expect.objectContaining(support),
    );
    expect(capture.getResult()).toMatchObject({ messageIds: ["tlon-1"], visibleReplySent: true });
    expect(onDelivered).toHaveBeenCalledExactlyOnceWith(
      { text: "reply Generated" },
      finalInfo,
      expect.objectContaining({ visibleReplySent: true }),
    );
    expect(emitMessageSent).not.toHaveBeenCalled();
  });

  it("falls back to direct hooks before queueing when durable delivery is unsupported", async () => {
    resolveOutboundDurableFinalDeliverySupport.mockResolvedValueOnce({
      ok: false,
      reason: "missing_outbound_handler",
    });
    const runMessageSending = messageSending(async ({ content }) => ({
      content: content + " + direct-hook",
    }));
    const deliver = vi.fn(async () => ({ messageIds: ["legacy-1"], visibleReplySent: true }));
    await runRouted(
      { deliver, durable: { replyToMode: "first" } },
      { To: "chat-1", MessageThreadId: 777 },
    );
    expect(sendDurableMessageBatch).not.toHaveBeenCalled();
    expect(runMessageSending).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith({ text: "reply + direct-hook" }, finalInfo);
  });

  it.each(["preflight", "partial"] as const)(
    "keeps durable %s failures terminal without direct delivery",
    async (failure) => {
      if (failure === "preflight") {
        resolveOutboundDurableFinalDeliverySupport.mockRejectedValueOnce(new Error("failed"));
      } else {
        sendDurableMessageBatch.mockResolvedValueOnce({
          ...createDurableSendResult(["tg-1"]),
          status: "partial_failed",
          error: new Error("failed"),
          sentBeforeError: true,
        });
      }
      const deliver = vi.fn();
      const error: unknown = await runAssembled({
        delivery: { deliver, durable: { replyToMode: "first" } },
        dispatchReplyWithBufferedBlockDispatcher: createDirectDeliveryDispatch(),
      }).catch((caught: unknown) => caught);
      expect(error).toMatchObject(
        failure === "preflight"
          ? { message: "failed" }
          : { sentBeforeError: true, visibleReplySent: true },
      );
      expect(error).not.toHaveProperty("deliveredInFull");
      expect(sendDurableMessageBatch).toHaveBeenCalledTimes(failure === "preflight" ? 0 : 1);
      expect(deliver).not.toHaveBeenCalled();
    },
  );

  it("observes a native preview separately when a tool was the last payload", async () => {
    const onDelivered = vi.fn();
    const result = await runAssembled({
      dispatchReplyWithBufferedBlockDispatcher: async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver(
          { mediaUrl: "https://example.test/image.png" },
          { kind: "tool" },
        );
        return { queuedFinal: false, counts: { tool: 1, block: 0, final: 0 } };
      },
      delivery: {
        observeMessageSent: true,
        deliver: async () => ({ visibleReplySent: true, messageIds: ["image"] }),
        onDelivered,
        finalizePreview: () => ({
          visibleReplySent: true,
          content: "Done",
          messageIds: ["preview"],
        }),
      },
    });
    expectMessagesSent(["", "image"], ["Done", "preview"]);
    expect(onDelivered).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      dispatched: true,
      dispatchResult: { queuedFinal: false, observedReplyDelivery: true, counts: { final: 0 } },
    });
  });

  it.each(["steer", "followup"] as const)(
    "leaves the preview with the active %s turn",
    async (deferredToActiveRun) => {
      const finalizePreview = vi.fn();
      await runAssembled({
        dispatchReplyWithBufferedBlockDispatcher: async () => ({
          queuedFinal: false,
          counts: { tool: 0, block: 0, final: 0 },
          deferredToActiveRun,
        }),
        delivery: { observeMessageSent: true, deliver: vi.fn(), finalizePreview },
      });
      expectNoCalls(finalizePreview, emitMessageSent);
    },
  );

  it.each([
    new Error("close failed"),
    createChannelPartialDeliveryError(new Error("partial close"), { visibleReplySent: true }),
  ])("preserves dispatch failure when preview cleanup throws %s", async (closeError) => {
    const failure = new Error("dispatch failed");
    const finalizePreview = vi.fn(async () => {
      throw closeError;
    });
    await expect(
      runAssembled({
        dispatchReplyWithBufferedBlockDispatcher: async () => {
          throw failure;
        },
        delivery: { observeMessageSent: true, deliver: vi.fn(), finalizePreview },
      }),
    ).rejects.toBe(failure);
    expect(finalizePreview).toHaveBeenCalledOnce();
    expect(emitMessageSent).not.toHaveBeenCalled();
  });

  it("observes provider-finalized content and identity after deferred delivery settles", async () => {
    const events: string[] = [];
    const channel = new PluginInstance("telegram");
    const runtime = createPluginRuntimeStore<PluginRuntime>({ pluginId: "tg", errorMessage: "x" });
    channel.run(() => runtime.setRuntime(createPluginRuntimeMock()));
    const onAgentRunStart = vi.fn(() => (runtime.tryGetRuntime() ? "reply-dispatch" : "missing"));
    const dispatchRun: ReplyDispatchRun = {
      completionSource: "reply-dispatch",
      getResult: () => ({}),
    };
    emitMessageSent.mockImplementation(() => {
      events.push("message_sent");
    });
    const finalized = {
      content: "provider final text",
      messageIds: ["om-final"],
      visibleReplySent: true as const,
    };
    const finalization = createDeferred<typeof finalized>();
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      const started = pluginInstanceInvocation.exit(() =>
        params.replyOptions?.onAgentRunStart?.("run-finalized", undefined, dispatchRun),
      );
      expect(started).toBe("reply-dispatch");
      await params.dispatcherOptions.deliver({ text: "pre-final text" }, finalInfo);
      events.push("provider-finalized");
      finalization.resolve(finalized);
      return finalDispatch();
    });
    await channel.run(() =>
      runAssembled({
        channel: "feishu",
        routeSessionKey: "agent:main:feishu:peer",
        ctxPayload: createCtx({ Surface: "feishu", Provider: "feishu", OriginatingTo: "oc_chat" }),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        replyOptions: { onAgentRunStart },
        delivery: {
          deliver: async () => {
            events.push("deliver");
            return { visibleReplySent: false, finalization: finalization.promise };
          },
          observeMessageSent: true,
        },
      }),
    );
    await channel.dispose();
    expect(events).toEqual(["deliver", "provider-finalized", "message_sent"]);
    expect(onAgentRunStart).toHaveBeenCalledExactlyOnceWith(
      "run-finalized",
      undefined,
      dispatchRun,
    );
    expect(emitMessageSent).toHaveBeenCalledExactlyOnceWith({
      success: true,
      content: "provider final text",
      messageId: "om-final",
    });
    expect(createMessageSentEmitter).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "feishu",
        to: "oc_chat",
        runId: "run-finalized",
        sessionKeyForInternalHooks: "agent:main:feishu:peer",
      }),
    );
  });
});
