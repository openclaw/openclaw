import { ChannelType, type APIChannel } from "discord-api-types/v10";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import {
  createEmptyPluginRegistry,
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getSessionEntryAsync,
  loadTranscriptEvents,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearDiscordDmChannelCacheForTest } from "./dm-channel-cache.js";
import {
  createDiscordOutboundHoisted,
  installDiscordOutboundModuleSpies,
  resetDiscordOutboundMocks,
} from "./outbound-adapter.test-harness.js";
import {
  buildDiscordDmTranscriptRoute,
  resolveDiscordOutboundSessionRoute,
} from "./outbound-session-route.js";

const hoisted = createDiscordOutboundHoisted();
await installDiscordOutboundModuleSpies(hoisted);

let discordPlugin: typeof import("./channel.js").discordPlugin;
let deliverDiscordReply: typeof import("./monitor/reply-delivery.js").deliverDiscordReply;

beforeAll(async () => {
  ({ discordPlugin } = await import("./channel.js"));
  ({ deliverDiscordReply } = await import("./monitor/reply-delivery.js"));
});

const dmChannelId = "111";
const dmUserId = "222";
const dmSessionKey = `agent:main:discord:direct:${dmUserId}`;
const duplicateSessionKey = `agent:main:discord:channel:${dmChannelId}`;
const isolatedSessionKey = "agent:main:discord:direct:222:isolated-binding";

function makeCfg(storePath: string) {
  return {
    storePath,
    cfg: {
      channels: { discord: { token: "test-token" } },
      session: { store: storePath, dmScope: "per-channel-peer" as const },
    },
  };
}

async function seedSession(storePath: string, sessionKey: string, sessionId: string) {
  await upsertSessionEntry({
    agentId: "main",
    storePath,
    sessionKey,
    entry: { sessionId, updatedAt: Date.now() },
  });
}

async function historyText(storePath: string, sessionKey: string): Promise<string> {
  const entry = await getSessionEntryAsync({ agentId: "main", sessionKey, storePath });
  if (!entry) {
    return "";
  }
  const events = await loadTranscriptEvents({ sessionKey, sessionId: entry.sessionId, storePath });
  return JSON.stringify(events);
}

describe("Discord DM channel session routing", () => {
  beforeEach(() => {
    clearDiscordDmChannelCacheForTest();
    resetDiscordOutboundMocks(hoisted);
    const plugin = {
      ...discordPlugin,
      messaging: {
        ...discordPlugin.messaging,
        resolveOutboundSessionRoute: (
          params: Parameters<typeof resolveDiscordOutboundSessionRoute>[0],
        ) =>
          resolveDiscordOutboundSessionRoute({
            ...params,
            fetchChannel: async () =>
              ({
                id: dmChannelId,
                type: ChannelType.DM,
                recipients: [{ id: dmUserId }],
              }) as unknown as APIChannel,
          }),
      },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("records a cross-session send to the DM channel id in the DM session, not the duplicate", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { cfg, storePath } = makeCfg(state.path("sessions.json"));
      await seedSession(storePath, dmSessionKey, "dm-session");
      await seedSession(storePath, duplicateSessionKey, "duplicate-session");

      const sent = await sendDurableMessageBatch({
        cfg,
        channel: "discord",
        to: `channel:${dmChannelId}`,
        payloads: [{ text: "Automation" }],
        durability: "required",
        session: { key: "agent:main:isolated-automation", agentId: "main" },
      });

      expect(sent.status, JSON.stringify(sent)).toBe("sent");
      expect(await historyText(storePath, dmSessionKey)).toContain("Automation");
      expect(await historyText(storePath, duplicateSessionKey)).not.toContain("Automation");
    });
  });

  it("does not record a same-chat DM reply into either session when a duplicate exists", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { cfg, storePath } = makeCfg(state.path("sessions.json"));
      await seedSession(storePath, isolatedSessionKey, "isolated-session");
      await seedSession(storePath, duplicateSessionKey, "duplicate-session");
      const transcriptRoute = await buildDiscordDmTranscriptRoute({
        cfg,
        agentId: "main",
        userId: dmUserId,
        sessionKey: isolatedSessionKey,
      });

      const result = await deliverDiscordReply({
        cfg,
        replies: [{ text: "Reply" }],
        target: `channel:${dmChannelId}`,
        token: "test-token",
        textLimit: 2000,
        kind: "final",
        sessionKey: isolatedSessionKey,
        transcriptRoute,
      });

      expect(result.visibleReplySent).toBe(true);
      expect(hoisted.sendMessageDiscordMock).toHaveBeenCalledWith(
        `channel:${dmChannelId}`,
        "Reply",
        expect.anything(),
      );
      expect(await historyText(storePath, isolatedSessionKey)).not.toContain("Reply");
      expect(await historyText(storePath, duplicateSessionKey)).not.toContain("Reply");
    });
  });
});
