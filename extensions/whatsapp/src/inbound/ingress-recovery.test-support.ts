import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { expect, vi } from "vitest";
import { createMonitorContext } from "../auto-reply/monitor/monitor.test-support.js";
import { createWebOnMessageHandler } from "../auto-reply/monitor/on-message.js";
import {
  createWhatsAppIngressMonitor,
  type WhatsAppDurableInboundQueue,
} from "./durable-receive.js";
import { describeReplyContext, extractText } from "./extract.js";
import { createWhatsAppInboundMessageDebouncer } from "./message-debounce.js";
import { createTestWebInboundMessage } from "./test-message.test-helper.js";

const group = "123@g.us";

function inbound(id: string, body: string, sender: string, edit = false) {
  const mentioned = body.includes("@123");
  return createTestWebInboundMessage({
    event: { id, ...(edit && { revision: "edit" as const, isEdit: true }) },
    payload: { body },
    platform: {
      chatJid: group,
      senderJid: sender + "@s.whatsapp.net",
      selfJid: "123@s.whatsapp.net",
    },
    wasMentioned: mentioned,
    group: { mentions: { jids: mentioned ? ["123@s.whatsapp.net"] : [] } },
    admission: { conversation: { kind: "group", id: group }, sender: { id: "+" + sender } },
  });
}

export async function runWhatsAppInbox(
  stateDir: string,
  restart: boolean,
  scenario: "batch" | "blocked" | "restricted" | "quote" | "quote-middle" | "quote-middle-edited",
  dispatchReplyFromConfig: Parameters<
    typeof createWebOnMessageHandler
  >[0]["dispatchReplyFromConfig"],
) {
  const quoted = scenario.startsWith("quote");
  const middleQuote = scenario.startsWith("quote-middle");
  const queue: WhatsAppDurableInboundQueue = createChannelIngressQueueForTests({
    channelId: "whatsapp",
    accountId: "default",
    stateDir,
  });
  const context = createMonitorContext();
  const handler = createWebOnMessageHandler({
    ...context,
    buildContext: buildChannelInboundEventContext,
    dispatchReplyFromConfig,
    groupHistoryLimit: 10,
    cfg: {
      channels: {
        whatsapp:
          restart && scenario === "restricted"
            ? { groupPolicy: "allowlist", groupAllowFrom: ["+222"], contextVisibility: "allowlist" }
            : { groupPolicy: "open" },
      },
    },
  });
  const onError = vi.fn();
  const debouncer = createWhatsAppInboundMessageDebouncer({
    resolveDebounceMs: () => (!restart && scenario === "batch" ? 60_000 : 0),
    onMessage: handler,
    markRead: async () => {},
    onPendingWorkChanged: () => {},
    onError,
  });
  const monitor = createWhatsAppIngressMonitor({
    queue,
    pollIntervalMs: 10,
    onError,
    dispatch: async ({ message, receiveOrder }, lifecycle) => {
      const quote = describeReplyContext(message.message ?? undefined);
      await debouncer.enqueue({
        ...inbound(message.key.id!, extractText(message.message ?? undefined) ?? "", "222"),
        ...(quote && { quote: { context: quote } }),
        receiveOrder,
        turnAdoptionLifecycle: lifecycle,
      });
      return { kind: "deferred" };
    },
  });
  let order = 0;
  const send = (id: string, conversation: string) =>
    monitor.admit({
      message: {
        key: { remoteJid: group, id },
        message:
          quoted && id === "ask"
            ? {
                extendedTextMessage: {
                  text: conversation,
                  contextInfo: {
                    stanzaId: "note",
                    participant: "111@s.whatsapp.net",
                    quotedMessage: { conversation: "Thursday" },
                  },
                },
              }
            : { conversation },
      },
      receivedAt: Date.now(),
      receiveOrder: ++order,
    });
  try {
    monitor.start();
    if (!restart) {
      const note = inbound("note", "Thursday", "111");
      if (middleQuote) {
        const parts = [
          { id: "head", body: "Left sibling " + "L".repeat(2_000) },
          { id: "note", body: "Thursday" },
          { id: "tail", body: "R".repeat(2_000) + " Right sibling" },
        ];
        note.event.id = "tail";
        note.payload.body = parts.map((part) => part.body).join("\n");
        note.group!.batchedMessages = parts;
      } else if (quoted) {
        note.event.id = "sibling";
        note.payload.body += "\nKeep this sibling";
        note.group!.batchedMessages = [
          { id: "note", body: "Thursday" },
          { id: "sibling", body: "Keep this sibling" },
        ];
      }
      await handler(note);
      await handler(inbound("dock", "Dock 7", "222"));
      if (scenario === "batch") {
        await send("part", "Which");
        await send("middle", "day");
      }
      await send("ask", "Pickup @123?");
    }
    await monitor.waitForIdle();
    await debouncer.drain();
    if (!restart) {
      if (scenario !== "quote-middle") {
        await handler(inbound("note", "Friday", "111", true));
      }
      await handler(inbound("note", "Saturday", "222", true));
      if (middleQuote) {
        const entries = (await queue.listClaims()).flatMap((row) =>
          Object.values(row.metadata?.groupHistory ?? {}).flatMap((history) => history.entries),
        );
        const entry = entries.find((row) => row.parts.some((part) => part.id === "note"));
        expect(entry).toBeDefined();
        expect(entry!.parts.reduce((sum, part) => sum + part.body.length, 0)).toBeLessThanOrEqual(
          2_000,
        );
      }
      if (scenario === "blocked") {
        await send("next", "Remind me @123?");
        await monitor.waitForIdle();
      }
    } else {
      await handler(inbound("again", "Anything else @123?", "222"));
    }
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await monitor.stop();
    await Promise.allSettled(context.backgroundTasks);
  }
}
