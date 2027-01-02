import path from "node:path";
import * as channelInbound from "openclaw/plugin-sdk/channel-inbound";
import {
  addTestHook,
  createPluginRuntimeMock,
  createTestInboundDebounceFlush,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
  withPluginRuntimeRegistryScope,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { recordInboundSession } from "openclaw/plugin-sdk/conversation-runtime";
import { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRegistryOwner } from "openclaw/plugin-sdk/plugin-test-runtime";
import { dispatchReplyWithBufferedBlockDispatcher } from "openclaw/plugin-sdk/reply-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import type { waitForTransportReady } from "openclaw/plugin-sdk/transport-ready-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { imessagePlugin } from "./channel.js";
import type { createIMessageRpcClient } from "./client.js";
import {
  createIMessageConversationBindingManager,
  createIMessageConversationBindingManagerV2,
} from "./conversation-bindings.js";
import { monitorIMessageProvider } from "./monitor/monitor-provider.js";
import { setCachedIMessagePrivateApiStatus } from "./private-api-status.js";
import { getIMessageRuntime } from "./runtime.js";
import { installIMessageStateRuntimeForTest } from "./test-support/runtime.js";

const waitForTransportReadyMock = vi.hoisted(() =>
  vi.fn<typeof waitForTransportReady>(async () => {}),
);
const createIMessageRpcClientMock = vi.hoisted(() => vi.fn<typeof createIMessageRpcClient>());
const shouldDebounceTextInboundMock = vi.hoisted(() => vi.fn(() => false));
const directDeliveryProof = vi.hoisted(() => ({
  flush: false,
  onFlushed: undefined as (() => void) | undefined,
}));

vi.mock("openclaw/plugin-sdk/transport-ready-runtime", () => ({
  waitForTransportReady: waitForTransportReadyMock,
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  return {
    ...actual,
    createChannelInboundDebouncer: vi.fn(
      (opts: {
        shouldDebounce: (entry: unknown) => boolean;
        onFlush: (
          entries: unknown[],
          createFlush: typeof createTestInboundDebounceFlush,
        ) => { completion: Promise<void> };
      }) => ({
        debouncer: {
          enqueue: async (entry: unknown) => {
            opts.shouldDebounce(entry);
            if (directDeliveryProof.flush) {
              try {
                await opts.onFlush([entry], createTestInboundDebounceFlush).completion;
              } finally {
                directDeliveryProof.onFlushed?.();
              }
            }
          },
        },
      }),
    ),
    shouldDebounceTextInbound: shouldDebounceTextInboundMock,
  };
});

vi.mock("./client.js", () => ({
  createIMessageRpcClient: createIMessageRpcClientMock,
}));

vi.mock("./monitor/abort-handler.js", () => ({
  attachIMessageMonitorAbortHandler: vi.fn(() => () => {}),
}));

describe("iMessage plugin payload attachments", () => {
  beforeEach(() => {
    installIMessageStateRuntimeForTest();
    waitForTransportReadyMock.mockReset().mockResolvedValue(undefined);
    createIMessageRpcClientMock.mockReset();
    shouldDebounceTextInboundMock.mockReset().mockReturnValue(false);
    directDeliveryProof.flush = false;
    directDeliveryProof.onFlushed = undefined;
  });

  afterEach(() => {
    resetGlobalHookRunner();
    resetPluginRuntimeStateForTest();
    vi.restoreAllMocks();
  });

  it("warns once for the legacy binding factory and leaves V2 silent", () => {
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const params = { accountId: "factory-warning", cfg: {} };
    const bindings = createIMessageConversationBindingManagerV2(params);
    try {
      expect(warning).not.toHaveBeenCalled();
      createIMessageConversationBindingManager(params);
      createIMessageConversationBindingManager(params);
      const factoryWarnings = warning.mock.calls.filter(([message]) =>
        String(message).includes("createIMessageConversationBindingManager is deprecated"),
      );
      expect(factoryWarnings).toHaveLength(1);
      expect(factoryWarnings[0]?.[0]).toContain("createIMessageConversationBindingManagerV2");
      expect(factoryWarnings[0]?.[0]).toContain(
        "removal is pending until published plugins have migrated",
      );
    } finally {
      bindings.stop();
    }
  });

  it.each([
    { kind: "final", text: "provider-visible ordinary final", visible: true, groupReply: false },
    {
      kind: "tool",
      text: "<thinking>private reasoning</thinking>",
      visible: false,
      groupReply: false,
    },
    { kind: "final", text: "group answer", visible: true, groupReply: "answer" },
    { kind: "final", text: "group error", visible: true, groupReply: "error" },
    { kind: "final", text: "explicit reply", visible: false, groupReply: "cross-chat" },
  ] as const)(
    "settles rich-link $kind delivery through the provider, hooks, and SQLite ($groupReply)",
    async ({ kind, text, visible, groupReply }) => {
      const guid = `monitor-${kind}-${groupReply || visible}-guid`;
      if (groupReply === "cross-chat") {
        const { rememberIMessageReplyCache } = await import("./monitor-reply-cache.js");
        await rememberIMessageReplyCache({
          accountId: "default",
          chatId: 456,
          messageId: "other-chat-guid",
          timestamp: Date.now(),
        });
      }
      directDeliveryProof.flush = true;
      const flushed = Promise.withResolvers<void>();
      directDeliveryProof.onFlushed = flushed.resolve;
      const errors = vi.fn();
      const messageSent = vi.fn();
      const registry = createTestRegistry([
        { pluginId: "imessage", source: "test", plugin: imessagePlugin },
      ]);
      setActivePluginRegistry(registry);
      const owner = createPluginRegistryOwner(registry);
      const bindings = createIMessageConversationBindingManagerV2({ cfg: {} });
      addTestHook({
        registry,
        pluginId: "imessage-monitor-proof",
        hookName: "message_sent",
        handler: messageSent,
      });
      initializeGlobalHookRunner(registry);
      setCachedIMessagePrivateApiStatus("imsg", {
        available: true,
        v2Ready: true,
        selectors: {},
        rpcMethods: ["watch.subscribe", "send"],
      });

      const dispatch = vi.fn<typeof dispatchReplyWithBufferedBlockDispatcher>(async (params) => {
        if (kind === "final") {
          return await dispatchReplyWithBufferedBlockDispatcher({
            ...params,
            replyResolver: async () => {
              const prepared = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
              expect(prepared).toBeDefined();
              expect(prepared).not.toBe(registry);
              return groupReply === "cross-chat"
                ? { text, replyToId: "other-chat-guid" }
                : { text, isError: groupReply === "error" };
            },
          });
        }
        const settled = await params.dispatcherOptions.deliver({ text }, { kind });
        expect(settled).toMatchObject({
          visibleReplySent: false,
          suppression: { reason: "no_visible_result" },
        });
        return {
          queuedFinal: false,
          counts: { tool: 1, block: 0, final: 0 },
        };
      });
      const runActual = channelInbound.runChannelInboundEvent;
      vi.spyOn(channelInbound, "runChannelInboundEvent").mockImplementation(async (params) =>
        runActual({
          ...params,
          adapter: {
            ...params.adapter,
            resolveTurn: async (input, eventClass, preflight) => {
              const turn = await params.adapter.resolveTurn(input, eventClass, preflight);
              if (!("route" in turn) || !("delivery" in turn)) {
                throw new Error("expected assembled iMessage delivery turn");
              }
              if (kind === "final") {
                expect(turn.delivery.durable).toMatchObject({ to: expect.any(String) });
                expect(turn.delivery.durable).not.toHaveProperty("prepareRuntimeHandoff");
              }
              const { route, ...resolvedTurn } = turn;
              return {
                ...resolvedTurn,
                agentId: route.agentId,
                routeSessionKey: route.sessionKey,
                storePath: resolveStorePath(turn.cfg.session?.store, { agentId: route.agentId }),
                recordInboundSession,
                dispatchReplyWithBufferedBlockDispatcher: dispatch,
              };
            },
          },
        }),
      );

      const nativeClient = {
        request: vi.fn(async (method: string) => {
          if (method === "chats.list") {
            return {
              chats: [{ id: 123, guid: "iMessage;-;+15550001111", identifier: "+15550001111" }],
            };
          }
          if (method !== "send") {
            throw new Error(`unexpected native iMessage method ${method}`);
          }
          return { guid: `native-${kind}-guid`, status: "sent" };
        }),
        stop: vi.fn(async () => {}),
      };
      let onNotification: ((message: { method: string; params: unknown }) => void) | undefined;
      const watchClient = {
        request: vi.fn(async () => ({ subscription: 1 })),
        waitForClose: vi.fn(async () => {
          onNotification?.({
            method: "message",
            params: {
              message: {
                id: 91,
                guid,
                ...(groupReply
                  ? {
                      chat_guid: "iMessage;+;chat123",
                      reply_to_guid: "uncached-parent-guid",
                      reply_to_text: "previous message",
                      reply_to_sender: "+15550001111",
                    }
                  : {}),
                chat_id: 123,
                sender: "+15550001111",
                is_from_me: false,
                text: "https://example.com/article",
                attachments: [
                  {
                    original_path:
                      "/Users/openclaw/Library/Messages/Attachments/AA/BB/link.pluginPayloadAttachment",
                    mime_type: null,
                    missing: false,
                    transfer_name: "link.pluginPayloadAttachment",
                    uti: "com.apple.messages.pluginPayloadAttachment",
                  },
                ],
                is_group: Boolean(groupReply),
                created_at: new Date().toISOString(),
              },
            },
          });
          await flushed.promise;
        }),
        stop: vi.fn(async () => {}),
      };
      createIMessageRpcClientMock.mockImplementation(async (params) => {
        if (params?.onNotification) {
          onNotification = params.onNotification;
          return watchClient as never;
        }
        return nativeClient as never;
      });
      const pluginRuntime = createPluginRuntimeMock().channel;
      const channelRuntime = {
        runtimeContexts: pluginRuntime.runtimeContexts,
        inbound: { buildContext: channelInbound.buildChannelInboundEventContext },
      };

      try {
        await withPluginRuntimeRegistryScope(registry, () =>
          monitorIMessageProvider({
            channelRuntime,
            scheduler: createTestPluginServiceScheduler(),
            config: {
              plugins: { slots: { memory: "none" } },
              channels: {
                imessage: {
                  ...(groupReply
                    ? {
                        remoteHost: "test@example.invalid",
                        groups: { "123": { requireMention: false } },
                        groupPolicy: "allowlist",
                        groupAllowFrom: ["+15550001111"],
                      }
                    : {}),
                  dmPolicy: "allowlist",
                  allowFrom: ["+15550001111"],
                  includeAttachments: true,
                  sendReadReceipts: false,
                },
              },
              messages: { inbound: { debounceMs: 0 } },
              session: { mainKey: "main" },
            } as never,
            runtime: { error: errors, exit: vi.fn(), log: vi.fn() },
          }),
        );
      } finally {
        bindings.stop();
        await owner.close();
      }

      if (groupReply === "cross-chat") {
        expect(errors.mock.calls).toEqual([
          [expect.stringContaining("belongs to a different chat")],
        ]);
        expect(nativeClient.request.mock.calls).toEqual([
          [
            "send",
            expect.objectContaining({
              chat_id: 123,
              text: "Part of my reply may be missing. Please ask again.",
            }),
            expect.any(Object),
          ],
        ]);
        return;
      }
      expect(errors.mock.calls).toEqual([]);
      expect(shouldDebounceTextInboundMock).toHaveBeenCalledWith(
        expect.objectContaining({ text: "https://example.com/article", hasMedia: false }),
      );
      if (!visible) {
        expect(nativeClient.request).not.toHaveBeenCalled();
        expect(messageSent).not.toHaveBeenCalled();
        return;
      }
      expect(dispatch).toHaveBeenCalledOnce();
      expect(nativeClient.request.mock.calls).toEqual([
        [
          "send",
          expect.objectContaining({
            chat_id: 123,
            text,
            ...(groupReply ? { reply_to: guid } : {}),
          }),
          expect.any(Object),
        ],
        ...(groupReply ? [] : [["chats.list", { limit: 1000 }, expect.any(Object)]]),
      ]);
      expect(messageSent).toHaveBeenCalledOnce();
      expect(messageSent).toHaveBeenCalledWith(
        expect.objectContaining({ content: text, success: true, messageId: `native-${kind}-guid` }),
        expect.objectContaining({ channelId: "imessage" }),
      );

      const { DatabaseSync } = await import("node:sqlite");
      const database = new DatabaseSync(
        path.join(getIMessageRuntime().state.resolveStateDir(), "state", "openclaw.sqlite"),
        { readOnly: true },
      );
      try {
        const persisted = database
          .prepare(
            "SELECT value_json FROM plugin_state_entries WHERE plugin_id = ? AND namespace = ?",
          )
          .all("imessage", "imessage.sent-echoes");
        expect(persisted).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ value_json: expect.stringContaining(`native-${kind}-guid`) }),
          ]),
        );
      } finally {
        database.close();
      }
    },
  );
});
