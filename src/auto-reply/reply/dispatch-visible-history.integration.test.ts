import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { appendExactAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveOutboundSessionRoute } from "../../infra/outbound/outbound-session.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withReplyDispatcher } from "../dispatch-dispatcher.js";
import { dispatchReplyFromConfig } from "./dispatch-from-config.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { routeReply } from "./route-reply.js";

const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
  pluginId: "telegram",
  artifactBasename: "channel-plugin-api.ts",
});
const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
  pluginId: "discord",
  artifactBasename: "channel-plugin-api.ts",
});

const cases = [
  {
    name: "Telegram shared DM",
    channel: "telegram",
    dmScope: "main",
    to: "12345",
    key: "agent:main:main",
  },
  {
    name: "Telegram peer DM",
    channel: "telegram",
    dmScope: "per-channel-peer",
    to: "12345",
    key: "agent:main:telegram:direct:12345",
  },
  {
    name: "Telegram forum topic",
    channel: "telegram",
    to: "-100123:topic:42",
    threadId: 42,
    key: "agent:main:telegram:group:-100123:topic:42",
  },
  {
    name: "Discord channel",
    channel: "discord",
    to: "channel:123456789",
    key: "agent:main:discord:channel:123456789",
  },
  { name: "Control UI", channel: "webchat", to: "browser", key: "agent:main:browser" },
] as const;

describe("same-chat final reply history", () => {
  const originalRegistry = captureActivePluginRegistrySnapshot();
  afterEach(() => restoreActivePluginRegistrySnapshot(originalRegistry));

  it.each(cases)("does not add a second model row for $name", async (scenario) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = path.join(state.stateDir, "agents", "main", "sessions", "sessions.json");
      const cfg: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          entries: { main: {} },
          defaults: { workspace: state.workspaceDir },
        },
        session: { store: storePath, dmScope: "dmScope" in scenario ? scenario.dmScope : "main" },
        messages: { visibleReplies: "automatic" },
      };
      const text = `One final reply for ${scenario.name}.`;
      const sent: string[] = [];
      const threadId = "threadId" in scenario ? scenario.threadId : undefined;
      if (scenario.channel !== "webchat") {
        const real = scenario.channel === "telegram" ? telegramPlugin : discordPlugin;
        const plugin = createOutboundTestPlugin({
          id: scenario.channel,
          capabilities: real.capabilities,
          messaging: real.messaging,
          outbound: {
            deliveryMode: "direct",
            sendText: async ({ text: content }) => {
              sent.push(content);
              return { channel: scenario.channel, messageId: "confirmed-final" };
            },
          },
        });
        setActivePluginRegistry(
          createTestRegistry([{ pluginId: plugin.id, source: "test", plugin }]),
        );
        expect(
          await resolveOutboundSessionRoute({
            cfg,
            channel: scenario.channel,
            agentId: "main",
            target: scenario.to,
            threadId,
          }),
        ).toMatchObject({ sessionKey: scenario.key });
      } else {
        setActivePluginRegistry(createTestRegistry([]));
      }
      const target = {
        agentId: "main",
        sessionKey: scenario.key,
        sessionId: "same-chat",
        storePath,
      };
      // No delivery hint: the channel resolver must identify the inbound chat by key.
      await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
      const dispatcher = createReplyDispatcher({
        deliver: async (payload) => {
          if (scenario.channel === "webchat") {
            sent.push(payload.text ?? "");
            return { visibleReplySent: true };
          }
          const result = await routeReply({
            cfg,
            channel: scenario.channel,
            to: scenario.to,
            sessionKey: scenario.key,
            threadId,
            payload,
            replyKind: "final",
            mirror: false,
          });
          expect(result).toMatchObject({ ok: true, delivered: true });
          return { visibleReplySent: result.delivered };
        },
      });
      await withReplyDispatcher({
        dispatcher,
        run: () =>
          dispatchReplyFromConfig({
            cfg,
            dispatcher,
            ctx: {
              AgentId: "main",
              Body: "Reply once.",
              CommandAuthorized: true,
              Provider: scenario.channel,
              Surface: scenario.channel,
              ChatType:
                threadId !== undefined
                  ? "group"
                  : scenario.channel === "discord"
                    ? "channel"
                    : "direct",
              From: scenario.to,
              To: scenario.to,
              SessionKey: scenario.key,
              MessageSid: `same-chat-${scenario.name}`,
              InboundAccessAuthorized: true,
            },
            replyResolver: async () => {
              // The model runtime persists its final before dispatching it to the chat.
              expect(
                await appendExactAssistantMessageToSessionTranscript({
                  ...target,
                  config: cfg,
                  message: {
                    role: "assistant",
                    content: [{ type: "text", text }],
                    api: "openai-responses",
                    provider: "openai",
                    model: "test-model",
                    stopReason: "stop",
                    timestamp: 1,
                    usage: {
                      input: 0,
                      output: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 0,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                  },
                }),
              ).toMatchObject({ ok: true });
              return { text };
            },
          }),
      });
      expect(sent).toEqual([text]);
      const entry = loadSessionEntryReadOnly(target);
      expect(entry?.sessionId).toBe(target.sessionId);
      const messages = (await loadTranscriptEvents(target))
        .map(readTranscriptEventMessage)
        .filter(Boolean);
      expect(messages).toEqual([
        expect.objectContaining({ model: "test-model", content: [{ type: "text", text }] }),
      ]);
    });
  });
});
