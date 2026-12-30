import fs from "node:fs/promises";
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
import { MEDIA_MAX_BYTES } from "../../media/store.js";
import { sendDurableMessageBatch } from "../../plugin-sdk/channel-outbound.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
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
  mediaUrl?: string,
): Promise<{ coreSends: number; history: unknown[] }> {
  return await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-plugin-visible-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = {
      session: { store: storePath },
      ...(mediaUrl ? { agents: { defaults: { workspace: path.dirname(mediaUrl) } } } : {}),
    };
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
          mediaUrl,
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
        history: events
          .map(readTranscriptEventMessage)
          .flatMap((message) => (message ? [readAssistantDisplayContent(message)] : [])),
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
  {
    outcome: "sent",
    shown: {
      type: "text",
      text: "Attachment sent to the channel. Preview unavailable in chat history.",
    },
  },
  {
    outcome: "not_sent",
    shown: {
      type: "attachment_error",
      attachment: {
        code: "delivery-failed",
        kind: "image",
        label: "recording.gif",
        mimeType: "image/gif",
      },
    },
  },
])("records a file without a preview as $outcome when the plugin's receipt says so", async (c) => {
  const recording = path.join(tempDirs.make("openclaw-plugin-media-"), "recording.gif");
  await fs.writeFile(recording, "GIF89a");
  await fs.truncate(recording, MEDIA_MAX_BYTES + 1);
  const media = [{ index: 0, outcome: c.outcome }];
  const receipt = { parts: [{ platformMessageId: "native", kind: "media", index: 0, media }] };
  const result = await sendThroughPluginAction(
    async () => ({ content: [], details: { ok: true, messageId: "native", receipt } }),
    undefined,
    recording,
  );
  expect(result).toEqual({ coreSends: 0, history: [[...visibleRow, c.shown]] });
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
