import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { expect, vi } from "vitest";
import { createMonitorContext } from "../auto-reply/monitor/monitor.test-support.js";
import { createWebOnMessageHandler } from "../auto-reply/monitor/on-message.js";
import {
  createWhatsAppIngressMonitor,
  type WhatsAppDurableInboundQueue,
} from "./durable-receive.js";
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
  scenario: "batch" | "blocked" | "restricted",
  dispatchReplyFromConfig: Parameters<
    typeof createWebOnMessageHandler
  >[0]["dispatchReplyFromConfig"],
) {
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
      await debouncer.enqueue({
        ...inbound(message.key.id!, message.message!.conversation!, "222"),
        receiveOrder,
        turnAdoptionLifecycle: lifecycle,
      });
      return { kind: "deferred" };
    },
  });
  let order = 0;
  const send = (id: string, conversation: string) =>
    monitor.admit({
      message: { key: { remoteJid: group, id }, message: { conversation } },
      receivedAt: Date.now(),
      receiveOrder: ++order,
    });
  try {
    monitor.start();
    if (!restart) {
      await handler(inbound("note", "Thursday", "111"));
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
      await handler(inbound("note", "Friday", "111", true));
      await handler(inbound("note", "Saturday", "222", true));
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
