import path from "node:path";
import { afterEach, expect, it } from "vitest";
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

// Sends one message from an isolated producer through a plugin action; returns destination history.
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

// Telegram's action runtime sends through this SDK owner under the plugin context's policy
// key, then returns the native receipt.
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

// A direct message in a shared main session: the turn's policy key names the person, the run
// writes to the main session. The message tool passes both keys to runMessageAction.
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
