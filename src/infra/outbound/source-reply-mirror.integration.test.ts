import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import {
  appendTranscriptMessages,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { mirrorDeliveredSourceReplyToTranscript } from "./source-reply-mirror.js";

afterEach(() => resetPluginRuntimeStateForTest());

it("saves both delivered group answers when their quotes name different inbound messages", async () => {
  const { whatsappSetupPlugin } = await loadBundledPluginFacade<{
    whatsappSetupPlugin: ChannelPlugin;
  }>({ pluginId: "whatsapp", artifactBasename: "setup-plugin-api.js" });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "whatsapp", plugin: whatsappSetupPlugin, source: "test" }]),
  );
  await withOpenClawTestState({ label: "quoted-group-replies" }, async (state) => {
    const target = "120363000000000001@g.us";
    const sessionKey = `agent:main:whatsapp:group:${target}`;
    const sessionId = "quoted-group-replies";
    const scope = {
      agentId: "main",
      sessionKey,
      sessionId,
      storePath: path.join(state.sessionsDir(), "sessions.json"),
    };
    await replaceSessionEntry(scope, { sessionId, chatType: "group", updatedAt: 1 });
    const questions = ["First question", "Second question"].map((text) => ({
      message: { role: "user", content: [{ type: "text", text }] },
    }));
    await appendTranscriptMessages(scope, { messages: questions });
    expect(
      (await loadTranscriptEvents(scope))
        .map(readTranscriptEventMessage)
        .filter((message) => message !== undefined),
    ).toMatchObject(questions.map(({ message }) => message));
    for (const [replyTo, message] of [
      ["M1", "First answer"],
      ["M2", "Second answer"],
    ]) {
      const result = { channel: "whatsapp", messageId: `sent-${replyTo}`, to: target };
      const params = {
        action: "send",
        channel: "whatsapp",
        cfg: {},
        sessionKey,
        sessionId,
        actionParams: { target, message, replyTo },
        idempotencyKey: `send-${replyTo}`,
        sourceReplyFinal: true,
        toolContext: {
          currentChannelProvider: "whatsapp",
          currentChannelId: target,
          currentMessagingTarget: target,
          currentChatType: "group" as const,
          currentMessageId: "M1",
        },
        deliveredPayload: {
          ...result,
          receipt: createMessageReceiptFromOutboundResults({
            results: [result],
            replyToId: replyTo,
          }),
        },
      };
      await mirrorDeliveredSourceReplyToTranscript(params);
      await mirrorDeliveredSourceReplyToTranscript(params);
    }
    const messages = (await loadTranscriptEvents(scope))
      .map(readTranscriptEventMessage)
      .filter((message) => message !== undefined);
    expect(messages).toMatchObject([
      ...questions.map(({ message }) => message),
      { role: "assistant", content: [{ type: "text", text: "First answer" }] },
      { role: "assistant", content: [{ type: "text", text: "Second answer" }] },
    ]);
  });
});
