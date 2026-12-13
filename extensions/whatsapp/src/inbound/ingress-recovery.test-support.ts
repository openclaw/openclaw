import { createHash } from "node:crypto";
import type { WAMessage } from "baileys";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { GetReplyOptions, MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import { expect, vi } from "vitest";
import {
  groupHistoryScope,
  isWhatsAppGroupHistorySenderVisible,
} from "../auto-reply/monitor/inbound-context.js";
import { serializeWhatsAppDurableInboundMessage } from "./durable-payload.js";
import {
  createWhatsAppIngressMonitor,
  type WhatsAppDurableInboundQueue,
  type WhatsAppIngressMetadata,
} from "./durable-receive.js";
import { extractExternalAdReplyContext, extractText } from "./extract.js";
import { resolveWhatsAppIngressLifecycle } from "./ingress-lifecycle.js";
import { createWhatsAppInboundMessageDebouncer } from "./message-debounce.js";
import { createTestWebInboundMessage } from "./test-message.test-helper.js";

const JID = "1@s.whatsapp.net";
const message = (
  id: string,
  timestamp: number,
  content: WAMessage["message"] = { conversation: id },
): WAMessage => ({
  key: { remoteJid: JID, id, fromMe: false },
  messageTimestamp: timestamp,
  message: content,
});

export async function runWhatsAppIngressRecoveryScenario(
  options: {
    stateDir: string;
    initialLimit: number;
    limit: number;
    onlyBob: boolean;
    withEdit: boolean;
  },
  buildPrompt: (context: MsgContext, options: GetReplyOptions) => Promise<string>,
) {
  const sessionKey = "agent:main:whatsapp:group:deliveries";
  const bob = "+15550001111";
  const alice = "+15550002222";
  const histories = new Map();
  const restored: Array<{ id?: string; prompt: string }> = [];
  let recovering = false;
  const onError = vi.fn();
  const queue = createChannelIngressQueueForTests<
    Parameters<WhatsAppDurableInboundQueue["enqueue"]>[1],
    WhatsAppIngressMetadata
  >({ channelId: "whatsapp", accountId: "acct", stateDir: options.stateDir });
  const debouncer = createWhatsAppInboundMessageDebouncer({
    resolveDebounceMs: () => 60_000,
    markRead: async () => {},
    onError,
    onPendingWorkChanged: () => {},
    onMessage: async (msg) => {
      const lifecycle = resolveWhatsAppIngressLifecycle(msg);
      if (!lifecycle?.groupHistory) {
        throw new Error("Expected WhatsApp ingress history checkpoint");
      }
      const checkpoint = lifecycle.groupHistory;
      const admitted = checkpoint.read(sessionKey);
      const entries =
        !recovering && options.initialLimit > 0 && msg.event.id === "first"
          ? [
              { sender: "Alice", body: "The delivery is Thursday." },
              { sender: "Bob", body: "Bring the receipt." },
            ]
          : [];
      const prompt = await buildPrompt(
        {
          Body: msg.payload.body,
          Provider: "whatsapp",
          ChatType: "group",
          SenderId: bob,
          MessageSid: msg.event.id,
          SessionKey: sessionKey,
          InboundEventKind: "user_request",
          InboundHistory: entries,
          ChannelStructuredContext: msg.payload.channelStructuredContext,
        },
        {
          pendingGroupHistory: {
            ...groupHistoryScope(
              histories,
              sessionKey,
              undefined,
              entries,
              entries.map((entry) => ({
                entry,
                senderIds: [entry.sender === "Alice" ? alice : bob],
              })),
            ),
            limit: recovering ? options.limit : options.initialLimit,
            rowCount: entries.length,
            includesSender: (ids) =>
              isWhatsAppGroupHistorySenderVisible(
                {
                  mode: "allowlist",
                  groupPolicy: "allowlist",
                  groupAllowFrom: recovering && options.onlyBob ? [bob] : [alice, bob],
                },
                ids,
              ),
            restored: admitted,
            capture: (snapshot) => checkpoint.capture(sessionKey, snapshot),
          },
        },
      );
      await checkpoint.settled();
      expect(checkpoint.read(sessionKey)).toEqual(admitted);
      if (recovering) {
        restored.push({ id: msg.event.id, prompt });
        await lifecycle.onAdopted();
      } else {
        lifecycle.onDeferred();
      }
    },
  });
  const dispatch: Parameters<typeof createWhatsAppIngressMonitor>[0]["dispatch"] = async (
    inbound,
    lifecycle,
  ) => {
    const raw = inbound.message;
    const edit = raw.message?.protocolMessage;
    const content = edit?.editedMessage ?? raw.message ?? undefined;
    const ad = extractExternalAdReplyContext(content);
    await debouncer.enqueue({
      ...createTestWebInboundMessage({
        event: {
          id: edit?.key?.id ?? raw.key.id ?? undefined,
          isEdit: Boolean(edit),
          timestamp: Number(raw.messageTimestamp),
        },
        payload: {
          body: extractText(content) ?? "",
          channelStructuredContext: ad
            ? [
                {
                  label: "WhatsApp external ad reply",
                  source: "whatsapp",
                  type: "external_ad_reply",
                  payload: ad,
                },
              ]
            : undefined,
        },
        platform: { chatJid: JID, sender: { e164: bob } },
        admission: { conversation: { kind: "group", id: JID } },
      }),
      receiveOrder: inbound.receiveOrder,
      turnAdoptionLifecycle: lifecycle,
    });
    return { kind: "deferred" };
  };
  const createMonitor = () => createWhatsAppIngressMonitor({ queue, pollIntervalMs: 10, dispatch });
  let active = createMonitor();
  try {
    active.start();
    const ad = { title: "Delivery offer", body: "Book Thursday" };
    const batches = [
      [
        message("first-part", 1, {
          extendedTextMessage: { text: "first-part", contextInfo: { externalAdReply: ad } },
        }),
        message("first", 3),
      ],
      [message("second", 2)],
    ];
    if (options.withEdit) {
      batches[0]!.push(
        message("raw-edit", 4, {
          protocolMessage: {
            type: 14,
            key: { remoteJid: JID, id: "first-part" },
            editedMessage: {
              extendedTextMessage: {
                text: "corrected first-part",
                contextInfo: { externalAdReply: ad },
              },
            },
          },
        }),
      );
    }
    let order = 0;
    for (const batch of batches) {
      for (const raw of batch) {
        order++;
        await active.admit({ message: raw, receivedAt: order, receiveOrder: order });
      }
      await active.waitForIdle();
      await debouncer.drain();
    }
    await active.stop();
    recovering = true;
    active = createMonitor();
    active.start();
    await active.waitForIdle();
    await debouncer.drain();
    expect(onError).not.toHaveBeenCalled();
    expect(await queue.listClaims()).toEqual([]);
    for (const raw of batches.flat()) {
      const id = createHash("sha256")
        .update(JID + "\n" + raw.key.id)
        .digest("hex");
      await expect(
        queue.enqueue(id, {
          message: serializeWhatsAppDurableInboundMessage({
            key: raw.key,
            message: { conversation: "hi" },
          }),
          receivedAt: 1,
        }),
      ).resolves.toMatchObject({ kind: "completed" });
    }
    return restored;
  } finally {
    await active.stop();
  }
}
