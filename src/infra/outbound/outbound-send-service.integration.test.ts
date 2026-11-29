import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { MessageReceipt } from "../../channels/message/types.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import {
  createMessageReceiptFromOutboundResults,
  sendDurableMessageBatch,
} from "../../plugin-sdk/channel-outbound.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { executeSendAction } from "./outbound-send-service.js";

const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
  pluginId: "slack",
  artifactBasename: "api.ts",
});
const { slackActionRuntime } = await loadBundledPluginFacade<{
  slackActionRuntime: {
    sendSlackMessage: (
      to: string,
      text: string,
      options: unknown,
    ) => Promise<{
      messageId: string;
      channelId: string;
      receipt: MessageReceipt;
    }>;
  };
}>({ pluginId: "slack", artifactBasename: "runtime-api.ts" });
const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
  pluginId: "discord",
  artifactBasename: "api.ts",
});
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
    }
    cleanup();
  }),
);

it("records a plugin action's durable send in destination history exactly once", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-plugin-visible-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store: storePath } };
    const route = {
      sessionKey: "agent:main:telegram:direct:123",
      baseSessionKey: "agent:main:telegram:direct:123",
      recipientSessionExact: true,
      peer: { kind: "direct" as const, id: "123" },
      chatType: "direct" as const,
      from: "telegram:123",
      to: "123",
    };
    let platformSends = 0;
    const plugin = {
      ...createOutboundTestPlugin({
        id: "telegram",
        outbound: {
          deliveryMode: "direct",
          sendText: async () => {
            platformSends++;
            return { channel: "telegram", messageId: "platform-message" };
          },
        },
        messaging: { resolveOutboundSessionRoute: () => route },
      }),
      actions: {
        describeMessageTool: () => ({ actions: ["send" as const] }),
        handleAction: async () => {
          // Telegram's action runtime delegates its send to this SDK owner.
          const result = await sendDurableMessageBatch({
            cfg,
            channel: "telegram",
            to: "123",
            payloads: [{ text: "Visible plugin message" }],
            durability: "required",
          });
          expect(result.status).toBe("sent");
          return { content: [], details: { ok: true, messageId: "platform-message" } };
        },
      },
    };
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    try {
      const params = { to: "123", message: "Visible plugin message" };
      let accepted = 0;
      expect(
        await executeSendAction({
          ...params,
          ctx: {
            cfg,
            channel: "telegram",
            channelPlugin: plugin,
            params,
            dryRun: false,
            transcriptRoute: route,
            idempotencyKey: "outer-action-identity",
            onSendAccepted: async () => {
              accepted++;
            },
            input: { cfg, action: "send", params },
          },
        }),
      ).toMatchObject({ handledBy: "plugin" });
      expect(platformSends).toBe(1);
      expect(accepted).toBe(1);
      const entry = loadSessionEntryReadOnly({ sessionKey: route.sessionKey, storePath });
      expect(entry).toBeDefined();
      const messages = (
        await loadTranscriptEvents({
          sessionKey: route.sessionKey,
          sessionId: entry!.sessionId,
          storePath,
        })
      )
        .map(readTranscriptEventMessage)
        .filter(Boolean);
      expect(messages).toEqual([
        expect.objectContaining({ content: [{ type: "text", text: "Visible plugin message" }] }),
      ]);
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});

it("settles native Slack broadcast sends once while preserving workspace and thread options", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-native-plugin-visible-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = {
      session: { store: storePath },
      channels: { slack: { botToken: "xoxb-fixture" } },
    };
    const route = {
      sessionKey: "agent:main:slack:channel:t123:c123:thread:111.222",
      baseSessionKey: "agent:main:slack:channel:t123:c123",
      recipientSessionExact: true,
      peer: { kind: "channel" as const, id: "C123" },
      chatType: "channel" as const,
      from: "slack:team:T123:channel:C123",
      to: "team:T123:channel:C123",
      threadId: "111.222",
    };
    const nativeSend = vi.spyOn(slackActionRuntime, "sendSlackMessage").mockResolvedValue({
      messageId: "native-message",
      channelId: "C123",
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ channel: "slack", messageId: "native-message" }],
        threadId: route.threadId,
      }),
    });
    const plugin = {
      ...slackPlugin,
      messaging: { ...slackPlugin.messaging, resolveOutboundSessionRoute: () => route },
    };
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "slack", source: "test", plugin }]));
    try {
      const params = {
        to: "channel:C123",
        message: "Visible broadcast",
        threadId: "111.222",
        replyBroadcast: true,
      };
      expect(
        await executeSendAction({
          to: params.to,
          message: params.message,
          threadId: params.threadId,
          ctx: {
            cfg,
            channel: "slack",
            channelPlugin: plugin,
            params,
            dryRun: false,
            transcriptRoute: route,
            input: {
              cfg,
              action: "send",
              params,
              sessionKey: "agent:main:isolated-automation",
              requesterAccountId: "default",
              toolContext: {
                currentChannelProvider: "slack",
                currentChannelId: "team:T123:channel:C123",
              },
            },
          },
        }),
      ).toMatchObject({ handledBy: "plugin" });
      expect(nativeSend).toHaveBeenCalledExactlyOnceWith(
        "team:T123:channel:C123",
        "Visible broadcast",
        expect.objectContaining({ threadTs: "111.222", replyBroadcast: true }),
      );
      const entry = loadSessionEntryReadOnly({ sessionKey: route.sessionKey, storePath });
      expect(entry).toBeDefined();
      const messages = (
        await loadTranscriptEvents({
          sessionKey: route.sessionKey,
          sessionId: entry!.sessionId,
          storePath,
        })
      )
        .map(readTranscriptEventMessage)
        .filter(Boolean);
      expect(messages).toEqual([
        expect.objectContaining({ content: [{ type: "text", text: "Visible broadcast" }] }),
      ]);
    } finally {
      nativeSend.mockRestore();
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});

it("settles a long Discord native action once without repeating its component factory", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-discord-native-visible-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = {
      session: { store: storePath },
      channels: { discord: { token: "fixture-token" } },
    };
    const route = {
      sessionKey: "agent:main:discord:channel:123456789012345678",
      baseSessionKey: "agent:main:discord:channel:123456789012345678",
      recipientSessionExact: true,
      peer: { kind: "channel" as const, id: "123456789012345678" },
      chatType: "channel" as const,
      from: "discord:channel:123456789012345678",
      to: "channel:123456789012345678",
    };
    const posts: unknown[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.hostname).toBe("discord.com");
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method === "GET") {
        return Response.json({ id: "123456789012345678", type: 0 });
      }
      expect(method).toBe("POST");
      expect(url.pathname).toMatch(/\/channels\/123456789012345678\/messages$/);
      const body =
        input instanceof Request
          ? await input.clone().text()
          : typeof init?.body === "string"
            ? init.body
            : "";
      posts.push(JSON.parse(body));
      return Response.json({
        id: String(223456789012345678n + BigInt(posts.length)),
        channel_id: "123456789012345678",
      });
    });
    const plugin = {
      ...discordPlugin,
      messaging: { ...discordPlugin.messaging, resolveOutboundSessionRoute: () => route },
    };
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
    try {
      const message = "Visible native text. ".repeat(150).trim();
      const components = vi.fn(() => []);
      const params = { to: route.to, message, components };
      expect(
        await executeSendAction({
          to: route.to,
          message,
          ctx: {
            cfg,
            channel: "discord",
            channelPlugin: plugin,
            params,
            dryRun: false,
            transcriptRoute: route,
            input: { cfg, action: "send", params, sessionKey: "agent:main:isolated-automation" },
          },
        }),
      ).toMatchObject({ handledBy: "plugin" });
      expect(components).toHaveBeenCalledOnce();
      expect(posts).toHaveLength(2);
      const entry = loadSessionEntryReadOnly({ sessionKey: route.sessionKey, storePath });
      expect(entry).toBeDefined();
      const messages = (
        await loadTranscriptEvents({
          sessionKey: route.sessionKey,
          sessionId: entry!.sessionId,
          storePath,
        })
      )
        .map(readTranscriptEventMessage)
        .filter(Boolean);
      expect(messages).toEqual([
        expect.objectContaining({ content: [{ type: "text", text: message }] }),
      ]);
    } finally {
      fetch.mockRestore();
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});
