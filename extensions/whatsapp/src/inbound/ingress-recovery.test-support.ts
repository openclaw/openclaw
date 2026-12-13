import { createHash } from "node:crypto";
import type { WAMessage } from "baileys";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { GetReplyOptions, MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import { expect, vi } from "vitest";
import {
  groupHistoryScope,
  isWhatsAppGroupHistorySenderVisible,
} from "../auto-reply/monitor/inbound-context.js";
import { createMonitorContext } from "../auto-reply/monitor/monitor.test-support.js";
import { createWebOnMessageHandler } from "../auto-reply/monitor/on-message.js";
import { serializeWhatsAppDurableInboundMessage } from "./durable-payload.js";
import {
  createWhatsAppIngressMonitor,
  type WhatsAppDurableInboundQueue,
  type WhatsAppIngressMetadata,
} from "./durable-receive.js";
import { extractExternalAdReplyContext, extractText } from "./extract.js";
import {
  attachWhatsAppIngressLifecycle,
  resolveWhatsAppIngressLifecycle,
} from "./ingress-lifecycle.js";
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

function createQueue(stateDir: string) {
  return createChannelIngressQueueForTests<
    Parameters<WhatsAppDurableInboundQueue["enqueue"]>[1],
    WhatsAppIngressMetadata
  >({ channelId: "whatsapp", accountId: "acct", stateDir });
}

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
  const queue = createQueue(options.stateDir);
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
              admitted,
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

export async function requeueWhatsAppQuestion(
  stateDir: string,
  enqueue: (ctx: MsgContext, opts: GetReplyOptions, restart: boolean) => Promise<void>,
) {
  const queue = createQueue(stateDir);
  const group = "123@g.us";
  const inbound = (id: string, body: string, sender = "111", isEdit = false) =>
    createTestWebInboundMessage({
      event: { id, isEdit },
      payload: { body },
      platform: {
        chatJid: group,
        senderJid: `${sender}@s.whatsapp.net`,
        selfJid: "123@s.whatsapp.net",
      },
      wasMentioned: id === "ask",
      group: { mentions: { jids: id === "ask" ? ["123@s.whatsapp.net"] : [] } },
      admission: { conversation: { kind: "group", id: group }, sender: { id: `+${sender}` } },
    });
  for (const restart of [false, true]) {
    const context = createMonitorContext();
    const handler = createWebOnMessageHandler({
      ...context,
      buildContext: buildChannelInboundEventContext,
      cfg: { channels: { whatsapp: { groupPolicy: "open" } } },
      groupHistoryLimit: 20,
      dispatchReplyFromConfig: async ({ ctx, replyOptions }) => {
        await enqueue(ctx, replyOptions!, restart);
        replyOptions!.turnAdoptionLifecycle!.onDeferred!();
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      },
    });
    const onError = vi.fn();
    const monitor = createWhatsAppIngressMonitor({
      queue,
      pollIntervalMs: 10,
      onError,
      dispatch: async ({ message: raw }, lifecycle) => {
        await handler(
          attachWhatsAppIngressLifecycle(
            inbound(raw.key.id!, raw.message!.conversation!, "222"),
            lifecycle,
          ),
        );
        return { kind: "deferred" };
      },
    });
    try {
      monitor.start();
      if (!restart) {
        await handler(inbound("note", "The delivery is Thursday."));
        const batchedMessages = [
          { id: "dock", body: `Dock 6 ${"d".repeat(500)}` },
          { id: "manifest", body: "a".repeat(1_000) },
          { id: "gate", body: "omitted-middle" },
          { id: "receipt", body: `${"z".repeat(1_000)} Bring the receipt.` },
        ];
        const folded = inbound("receipt", batchedMessages.map((part) => part.body).join("\n"));
        folded.group = { ...folded.group, batchedMessages };
        await handler(folded);
        await monitor.admit({
          message: {
            key: { remoteJid: group, id: "ask" },
            message: { conversation: "Which day @123?" },
          },
          receivedAt: 1,
        });
      }
      await monitor.waitForIdle();
      expect(onError).not.toHaveBeenCalled();
      const claims = await queue.listClaims();
      expect(claims).toHaveLength(1);
      const saved = Object.values(claims[0]!.metadata!.groupHistory!)[0]!.entries[1]!;
      const text = saved.parts.map((part) => part.body).join("\n");
      expect(text.length).toBeLessThanOrEqual(2_000);
      expect(text).not.toContain("omitted-middle");
      if (restart) {
        await handler(inbound("dock", "Dock 7", "111", true));
        await handler(inbound("gate", "Use gate B.", "111", true));
        await handler(inbound("note", "The delivery is Friday.", "111", true));
        await handler(inbound("note", "The delivery is Saturday.", "222", true));
      }
    } finally {
      await Promise.allSettled(context.backgroundTasks);
      await monitor.stop();
    }
  }
}
