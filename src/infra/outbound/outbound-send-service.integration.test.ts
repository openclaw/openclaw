import path from "node:path";
import { ChannelType, type APIChannel } from "discord-api-types/v10";
import { afterEach, expect, it } from "vitest";
import { resolveDiscordOutboundSessionRoute } from "../../../extensions/discord/src/outbound-session-route.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { AgentToolResult } from "../../agents/runtime/index.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { sendDurableMessageBatch } from "../../plugin-sdk/channel-outbound.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { runMessageAction } from "./message-action-runner.js";
import { executeSendAction } from "./outbound-send-service.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
    }
    cleanup();
  }),
);

const route = {
  sessionKey: "agent:main:telegram:direct:123",
  baseSessionKey: "agent:main:telegram:direct:123",
  recipientSessionExact: true,
  peer: { kind: "direct" as const, id: "123" },
  chatType: "direct" as const,
  from: "telegram:123",
  to: "123",
};

async function sendThroughPluginAction(
  handleAction: (cfg: OpenClawConfig) => Promise<AgentToolResult<unknown>>,
  sourceReplySessionKey?: string,
): Promise<{ coreSends: number; history: unknown[] }> {
  return await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-plugin-visible-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store: storePath } };
    let coreSends = 0;
    const plugin = {
      ...createOutboundTestPlugin({
        id: "telegram",
        outbound: {
          deliveryMode: "direct",
          sendText: async () => {
            coreSends++;
            return { channel: "telegram", messageId: "platform-message" };
          },
        },
        messaging: { resolveOutboundSessionRoute: () => route },
      }),
      actions: {
        describeMessageTool: () => ({ actions: ["send" as const] }),
        handleAction: async () => await handleAction(cfg),
      },
    };
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    try {
      const params = { to: "123", message: "Visible plugin message" };
      await expect(
        executeSendAction({
          ...params,
          ctx: {
            cfg,
            channel: "telegram",
            channelPlugin: plugin,
            params,
            dryRun: false,
            transcriptRoute: route,
            idempotencyKey: "outer-action-identity",
            input: {
              cfg,
              action: "send",
              params,
              sessionKey: "agent:main:isolated-automation",
              sourceReplySessionKey,
            },
          },
        }),
      ).resolves.toMatchObject({ handledBy: "plugin" });
      const entry = loadSessionEntryReadOnly({ sessionKey: route.sessionKey, storePath });
      const events = entry
        ? await loadTranscriptEvents({
            sessionKey: route.sessionKey,
            sessionId: entry.sessionId,
            storePath,
          })
        : [];
      return {
        coreSends,
        history: events.map(readTranscriptEventMessage).flatMap((m) => (m ? [m.content] : [])),
      };
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
}

const visibleRow = [{ type: "text", text: "Visible plugin message" }];

const sendDurablyUnderPolicyKey = async (cfg: OpenClawConfig) => {
  const sent = await sendDurableMessageBatch({
    cfg,
    channel: "telegram",
    to: "123",
    payloads: [{ text: "Visible plugin message" }],
    durability: "required",
    session: { key: "agent:main:isolated-automation" },
  });
  expect(sent.status).toBe("sent");
  return { content: [], details: { ok: true, messageId: "platform-message" } };
};

it("records a plugin action's durable send in destination history once", async () => {
  const result = await sendThroughPluginAction(sendDurablyUnderPolicyKey);
  expect(result).toEqual({ coreSends: 1, history: [visibleRow] });
});

it("does not record a plugin action's durable send into the run's own session", async () => {
  const result = await sendThroughPluginAction(sendDurablyUnderPolicyKey, route.sessionKey);
  expect(result).toEqual({ coreSends: 1, history: [] });
});

it("records a receipt-only plugin action in destination history once", async () => {
  const result = await sendThroughPluginAction(async () => ({
    content: [],
    details: { ok: true, messageId: "native-message" },
  }));
  expect(result).toEqual({ coreSends: 0, history: [visibleRow] });
});

it.each([
  { destination: "agent:main:main", history: [] },
  { destination: "agent:main:telegram:direct:456", history: [[{ type: "text", text: "Hi" }]] },
])("records a message-tool send into $destination only when it is another session", async (c) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-run-session-send-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store: storePath } };
    const destinationRoute = { ...route, sessionKey: c.destination, baseSessionKey: c.destination };
    const plugin = createOutboundTestPlugin({
      id: "telegram",
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "telegram", messageId: "platform-message" }),
      },
      messaging: {
        targetResolver: { looksLikeId: () => true },
        resolveOutboundSessionRoute: () => destinationRoute,
      },
    });
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    try {
      const result = await runMessageAction({
        cfg,
        action: "send",
        params: { channel: "telegram", target: "123", message: "Hi" },
        sessionKey: "agent:main:telegram:direct:123",
        sourceReplySessionKey: "agent:main:main",
        agentId: "main",
      });
      expect(result).toMatchObject({ kind: "send", handledBy: "core" });
      const entry = loadSessionEntryReadOnly({ sessionKey: c.destination, storePath });
      const events = entry
        ? await loadTranscriptEvents({
            sessionKey: c.destination,
            sessionId: entry.sessionId,
            storePath,
          })
        : [];
      expect(events.map(readTranscriptEventMessage).flatMap((m) => (m ? [m.content] : []))).toEqual(
        c.history,
      );
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});

const discordDmChannelId = "111";
const discordDmUserId = "222";
const discordDmSessionKey = `agent:main:discord:direct:${discordDmUserId}`;
const discordSecondSessionKey = `agent:main:discord:channel:${discordDmChannelId}`;

async function withDiscordDmPlugin<T>(
  run: (ctx: { cfg: OpenClawConfig; storePath: string }) => Promise<T>,
): Promise<T> {
  return await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-discord-dm-route-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store: storePath, dmScope: "per-channel-peer" as const } };
    const plugin = createOutboundTestPlugin({
      id: "discord",
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "discord", messageId: "platform-message" }),
      },
      messaging: {
        targetResolver: { looksLikeId: () => true },
        resolveOutboundSessionRoute: (params) =>
          resolveDiscordOutboundSessionRoute({
            ...params,
            fetchChannel: async () =>
              ({
                id: discordDmChannelId,
                type: ChannelType.DM,
                recipients: [{ id: discordDmUserId }],
              }) as unknown as APIChannel,
          }),
      },
    });
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
    try {
      return await run({ cfg, storePath });
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
}

async function readHistory(storePath: string, sessionKey: string): Promise<unknown[]> {
  const entry = loadSessionEntryReadOnly({ sessionKey, storePath });
  if (!entry) {
    return [];
  }
  const events = await loadTranscriptEvents({ sessionKey, sessionId: entry.sessionId, storePath });
  return events.map(readTranscriptEventMessage).flatMap((m) => (m ? [m.content] : []));
}

it("records a message-tool send to a Discord DM channel id in the DM session", async () => {
  await withDiscordDmPlugin(async ({ cfg, storePath }) => {
    const result = await runMessageAction({
      cfg,
      action: "send",
      params: { channel: "discord", target: `channel:${discordDmChannelId}`, message: "Hi" },
      sessionKey: "agent:main:isolated-automation",
      agentId: "main",
    });
    expect(result).toMatchObject({ kind: "send", handledBy: "core" });
    expect(await readHistory(storePath, discordDmSessionKey)).toEqual([
      [{ type: "text", text: "Hi" }],
    ]);
    expect(
      loadSessionEntryReadOnly({ sessionKey: discordSecondSessionKey, storePath }),
    ).toBeFalsy();
  });
});

it("does not record a Discord DM reply into a second channel session", async () => {
  await withDiscordDmPlugin(async ({ cfg, storePath }) => {
    const transcriptRoute = await resolveDiscordOutboundSessionRoute({
      cfg,
      agentId: "main",
      target: `user:${discordDmUserId}`,
    });
    const sent = await sendDurableMessageBatch({
      cfg,
      channel: "discord",
      to: `channel:${discordDmChannelId}`,
      payloads: [{ text: "Reply" }],
      durability: "required",
      session: { key: discordDmSessionKey, agentId: "main" },
      transcriptRoute,
    });
    expect(sent.status).toBe("sent");
    expect(await readHistory(storePath, discordDmSessionKey)).toEqual([]);
    expect(
      loadSessionEntryReadOnly({ sessionKey: discordSecondSessionKey, storePath }),
    ).toBeFalsy();
  });
});

it("records a cross-session durable send to a Discord DM channel id in the DM session", async () => {
  await withDiscordDmPlugin(async ({ cfg, storePath }) => {
    const sent = await sendDurableMessageBatch({
      cfg,
      channel: "discord",
      to: `channel:${discordDmChannelId}`,
      payloads: [{ text: "Automation" }],
      durability: "required",
      session: { key: "agent:main:isolated-automation", agentId: "main" },
    });
    expect(sent.status).toBe("sent");
    expect(await readHistory(storePath, discordDmSessionKey)).toEqual([
      [{ type: "text", text: "Automation" }],
    ]);
    expect(
      loadSessionEntryReadOnly({ sessionKey: discordSecondSessionKey, storePath }),
    ).toBeFalsy();
  });
});
