import fs from "node:fs/promises";
import path from "node:path";
import type { proto } from "baileys";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { expect, it, vi } from "vitest";
import type { GroupHistoryEntry } from "./auto-reply/monitor/inbound-context.js";
import { createWebOnMessageHandler } from "./auto-reply/monitor/on-message.js";
import { resolveWhatsAppInboundPolicy, resolveWhatsAppIngressAccess } from "./inbound-policy.js";
import { buildWhatsAppInboundAdmission } from "./inbound/admission.js";
import { createWhatsAppDurableInboundQueue } from "./inbound/durable-receive.js";
import { resolveWhatsAppIngressLifecycle } from "./inbound/ingress-lifecycle.js";
import { createWhatsAppInboundMessageDebouncer } from "./inbound/message-debounce.js";
import { createTestWebInboundMessage } from "./inbound/test-message.test-helper.js";
import {
  buildNotifyMessageUpsert,
  DEFAULT_ACCOUNT_ID,
  getAuthDir,
  installWebMonitorInboxUnitTestHooks,
  settleInboundWork,
  startInboxMonitor,
  waitForInboundWorkDrained,
  waitForMessageCalls,
  type InboxOnMessage,
} from "./monitor-inbox.test-harness.js";
import { lookupInboundMessageMeta } from "./quoted-message.js";

installWebMonitorInboxUnitTestHooks();

function groupMessage(id: string, text: string, n: number, sender = "111", group = "123") {
  return buildNotifyMessageUpsert({
    id,
    text,
    timestamp: 1_700_000_000 + n,
    participant: sender + "@s.whatsapp.net",
    remoteJid: group + "@g.us",
  }).messages[0]!;
}

it("checks retained edit admission before changing a buffered original or quote cache", async () => {
  let current: OpenClawConfig = { channels: { whatsapp: { groupPolicy: "open" } } };
  const resolveIngress = () =>
    resolveWhatsAppIngressAccess({
      cfg: current,
      policy: resolveWhatsAppInboundPolicy({ cfg: current, selfE164: "+123" }),
      isGroup: true,
      conversationId: "123@g.us",
      senderId: "+111",
    });
  const received = await resolveIngress();
  expect(received.ingress.admission).toBe("dispatch");
  const admission = buildWhatsAppInboundAdmission({
    policy: resolveWhatsAppInboundPolicy({ cfg: current, selfE164: "+123" }),
    access: received,
    channelIngress: received,
    resolveChannelIngress: resolveIngress,
    isGroup: true,
    conversationId: "123@g.us",
    senderId: "+111",
  });
  const base = {
    ...createTestWebInboundMessage({
      event: { id: "buffered-original" },
      payload: { body: "Thursday" },
      platform: { chatJid: "123@g.us", sender: { e164: "+111" }, senderJid: "111@s.whatsapp.net" },
      wasMentioned: false,
    }),
    admission,
  };
  const delivered: string[] = [];
  const debouncer = createWhatsAppInboundMessageDebouncer({
    resolveDebounceMs: () => 60_000,
    onMessage: async (message) => {
      delivered.push(message.payload.body);
    },
    markRead: async () => {},
    onPendingWorkChanged: () => {},
    onError: (error) => {
      throw error;
    },
  });
  await debouncer.enqueue(base);
  await debouncer.enqueue({
    ...base,
    event: { ...base.event, isEdit: true },
    payload: { body: "Friday" },
  });
  current = { channels: { whatsapp: { groupPolicy: "disabled" } } };
  expect((await resolveIngress()).ingress.admission).toBe("drop");
  await debouncer.drain();
  expect(delivered).toEqual(["Thursday"]);
  expect(
    lookupInboundMessageMeta(DEFAULT_ACCOUNT_ID, "123@g.us", "buffered-original"),
  ).toBeUndefined();
});

it("uses the latest text and native mention for edits to buffered group messages", async () => {
  const cfg: OpenClawConfig = {
    channels: { whatsapp: { groupPolicy: "open" } },
    messages: { inbound: { byChannel: { whatsapp: 10_000 } } },
  };
  const turns: Array<[string | undefined, string | undefined]> = [];
  const backgroundTasks = new Set<Promise<unknown>>();
  const handler = createWebOnMessageHandler({
    cfg,
    buildContext: buildChannelInboundEventContext,
    replyLogger: getChildLogger({ module: "buffered-edit-test" }),
    verbose: false,
    connectionId: "buffered-edit",
    maxMediaBytes: 1024,
    groupHistoryLimit: 1,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    backgroundTasks,
    replyResolver: async () => undefined,
    dispatchReplyFromConfig: async ({ ctx }) => {
      turns.push([ctx.MessageSid, ctx.RawBody]);
      return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
    },
  });
  const tagged = (text: string): proto.IMessage => ({
    extendedTextMessage: { text, contextInfo: { mentionedJid: ["123@s.whatsapp.net"] } },
  });
  const message = (id: string, group: string, content: proto.IMessage, n: number) => ({
    ...groupMessage(id, "", n, "111", group),
    message: content,
  });
  const edit = (id: string, group: string, target: string, content: proto.IMessage) =>
    message(
      id,
      group,
      {
        editedMessage: {
          message: { protocolMessage: { type: 14, key: { id: target }, editedMessage: content } },
        },
      },
      1,
    );
  const { sock, listener } = await startInboxMonitor(handler, { cfg });
  try {
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        message("control", "401", tagged("control @123"), 0),
        message("remove", "402", tagged("old @123"), 0),
        edit("remove-edit", "402", "remove", { conversation: "corrected without a tag" }),
        message("keep", "403", tagged("old @123"), 0),
        edit("keep-edit", "403", "keep", tagged("corrected @123")),
      ],
    });
    await waitForInboundWorkDrained();
  } finally {
    await listener.close();
    await Promise.allSettled(backgroundTasks);
  }
  expect(turns.toSorted(([left], [right]) => (left ?? "").localeCompare(right ?? ""))).toEqual([
    ["control", "control @123"],
    ["keep", "corrected @123"],
  ]);
});

it("keeps corrections to unread group text and dispatches only the edit with a native mention", async () => {
  const cfg: OpenClawConfig = { channels: { whatsapp: { groupPolicy: "open" } } };
  const control = createDeferred<void>();
  const turns: unknown[] = [];
  const backgroundTasks = new Set<Promise<unknown>>();
  const handler = createWebOnMessageHandler({
    cfg,
    buildContext: buildChannelInboundEventContext,
    replyLogger: getChildLogger({ module: "group-edit-test" }),
    verbose: false,
    connectionId: "group-edit",
    maxMediaBytes: 1024,
    groupHistoryLimit: 1,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    backgroundTasks,
    replyResolver: async () => undefined,
    dispatchReplyFromConfig: async ({ ctx }) => {
      turns.push([
        ctx.MessageSid,
        ctx.RawBody,
        ctx.InboundHistory?.map((entry) => entry.body) ?? [],
      ]);
      if (ctx.MessageSid === "control") {
        control.resolve();
      }
      return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
    },
  });
  const { sock, listener } = await startInboxMonitor(handler, {
    cfg,
    debounceMs: 60_000,
    shouldDebounce: (msg) => msg.event.id !== "control",
  });
  const text = "corrected @123";
  const editedMessage = {
    extendedTextMessage: { text, contextInfo: { mentionedJid: ["123@s.whatsapp.net"] } },
  };
  const edit = (id: string, n: number, target: string, content: proto.IMessage) => {
    const protocolMessage = { type: 14, key: { id: target }, editedMessage: content };
    return {
      ...groupMessage(id, "", n),
      message: { editedMessage: { message: { protocolMessage } } },
    };
  };
  try {
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        groupMessage("original", "quiet draft", 0),
        groupMessage("sibling", "keep this detail", 1),
        edit("quiet-edit", 2, "sibling", { conversation: "bring the @123 file" }),
        groupMessage("next-sibling", "and this one", 3),
        edit("unmatched-edit", 4, "missing", editedMessage),
        edit("stored-edit", 5, "next-sibling", { conversation: "and the revised note" }),
        edit("edit", 6, "original", editedMessage),
        edit("later-edit", 7, "original", editedMessage),
        { ...groupMessage("control", "", 8, "222"), message: editedMessage },
      ],
    });
    await control.promise;
  } finally {
    await listener.close();
    await Promise.allSettled(backgroundTasks);
  }
  expect(turns).toEqual([
    ["original", text, ["bring the @123 file\nand the revised note"]],
    ["control", text, []],
  ]);
});

it("rejects quiet corrections denied by fresh route admission", async () => {
  const cfg: OpenClawConfig = {
    channels: { whatsapp: { groupPolicy: "open", groups: { "*": { requireMention: true } } } },
  };
  let current = cfg;
  const histories = new Map<string, GroupHistoryEntry[]>();
  const backgroundTasks = new Set<Promise<unknown>>();
  const turns: string[][] = [];
  const received: string[] = [];
  const handler = createWebOnMessageHandler({
    cfg,
    verbose: false,
    connectionId: "fresh-edit-admission",
    maxMediaBytes: 1024,
    groupHistoryLimit: 10,
    groupHistories: histories,
    groupMemberNames: new Map(),
    backgroundTasks,
    replyLogger: getChildLogger({ module: "fresh-edit-admission" }),
    buildContext: buildChannelInboundEventContext,
    replyResolver: async () => undefined,
    dispatchReplyFromConfig: async ({ ctx }) => {
      turns.push(ctx.InboundHistory?.map((entry) => entry.body) ?? []);
      return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
    },
  });
  const { sock, listener } = await startInboxMonitor(
    async (msg) => {
      if (msg.event.isEdit) {
        received.push(msg.admission.ingress.admission);
        current =
          msg.payload.body === "Denied correction"
            ? { channels: { whatsapp: { groupPolicy: "disabled" } } }
            : cfg;
      }
      await handler(msg);
      current = cfg;
    },
    { cfg, loadConfig: () => current, debounceMs: 0 },
  );
  try {
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [groupMessage("fresh-original", "Thursday", 0)],
    });
    await waitForInboundWorkDrained();
    for (const [i, body] of ["Denied correction", "Friday"].entries()) {
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            ...groupMessage(`fresh-edit-${i}`, "", i + 1),
            message: {
              editedMessage: {
                message: {
                  protocolMessage: {
                    type: 14,
                    key: { id: "fresh-original" },
                    editedMessage: { conversation: body },
                  },
                },
              },
            },
          },
        ],
      });
      await waitForInboundWorkDrained();
      expect
        .soft([...histories.values()].flat().map((row) => row.body))
        .toEqual([i ? "Friday" : "Thursday"]);
      expect
        .soft(lookupInboundMessageMeta(DEFAULT_ACCOUNT_ID, "123@g.us", "fresh-original")?.body)
        .toBe(i ? "Friday" : "Thursday");
      expect.soft(turns).toEqual([]);
    }
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          ...groupMessage("fresh-question", "", 4),
          message: {
            extendedTextMessage: {
              text: "Which day? @123",
              contextInfo: { mentionedJid: ["123@s.whatsapp.net"] },
            },
          },
        },
      ],
    });
    await waitForInboundWorkDrained();
  } finally {
    await listener.close();
    await Promise.allSettled(backgroundTasks);
  }
  expect(received).toEqual(["dispatch", "dispatch"]);
  expect(turns).toEqual([["Friday"]]);
});

it("keeps linked-number and participant edits current without admitting outbound echoes", async () => {
  const cfg: OpenClawConfig = {
    channels: {
      whatsapp: {
        groupPolicy: "allowlist",
        groupAllowFrom: ["+123", "+111", "+222"],
        groups: { "*": { requireMention: true } },
      },
    },
  };
  const turns: Array<[string | undefined, string[]]> = [];
  const backgroundTasks = new Set<Promise<unknown>>();
  const handler = createWebOnMessageHandler({
    cfg,
    buildContext: buildChannelInboundEventContext,
    replyLogger: getChildLogger({ module: "linked-group-edit-test" }),
    verbose: false,
    connectionId: "linked-group-edit",
    maxMediaBytes: 1024,
    groupHistoryLimit: 10,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    backgroundTasks,
    replyResolver: async () => undefined,
    dispatchReplyFromConfig: async ({ ctx }) => {
      turns.push([ctx.MessageSid, ctx.InboundHistory?.map((entry) => entry.body) ?? []]);
      return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
    },
  });
  const { sock, listener } = await startInboxMonitor(handler, { cfg, debounceMs: 0 });
  try {
    for (const [sender, group] of [
      ["123", "501"],
      ["111", "502"],
    ]) {
      const original = groupMessage("original", "The delivery is Thursday.", 0, sender, group);
      original.key.fromMe = sender === "123";
      sock.ev.emit("messages.upsert", { type: "notify", messages: [original] });
      await waitForInboundWorkDrained();
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            ...original,
            key: { ...original.key, id: "edit" },
            message: {
              editedMessage: {
                message: {
                  protocolMessage: {
                    type: 14,
                    key: original.key,
                    editedMessage: { conversation: "The delivery is Friday." },
                  },
                },
              },
            },
          },
        ],
      });
      await waitForInboundWorkDrained();
      const sent = await listener.sendMessage(group + "@g.us", "Gateway outbound text");
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            ...groupMessage(sent.messageId!, "Gateway outbound text", 1, "123", group),
            key: {
              id: sent.messageId!,
              remoteJid: group + "@g.us",
              participant: "123@s.whatsapp.net",
              fromMe: true,
            },
          },
        ],
      });
      await waitForInboundWorkDrained();
      expect(turns).toHaveLength(group === "501" ? 0 : 1);
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            ...groupMessage("mention-" + group, "", 2, "222", group),
            message: {
              extendedTextMessage: {
                text: "@123 what is the delivery day?",
                contextInfo: { mentionedJid: ["123@s.whatsapp.net"] },
              },
            },
          },
        ],
      });
      await waitForInboundWorkDrained();
    }
  } finally {
    await listener.close();
    await Promise.allSettled(backgroundTasks);
  }
  expect(turns).toEqual([
    ["mention-501", ["The delivery is Friday."]],
    ["mention-502", ["The delivery is Friday."]],
  ]);
});

it("delivers shared contacts and ad referrals with follow-up text in the same batch", async () => {
  const onMessage = vi.fn<InboxOnMessage>(async () => {});
  const followUpPrepared = createDeferred<void>();
  const { listener, sock } = await startInboxMonitor(onMessage, {
    debounceMs: 60_000,
    shouldDebounce: (message) => {
      if (message.event.id === "follow-up") {
        followUpPrepared.resolve();
      }
      return true;
    },
  });
  const chat = { remoteJid: "999@s.whatsapp.net", fromMe: false };
  try {
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { ...chat, id: "first-card" },
          message: { contactMessage: { displayName: "Ada Example" } },
          messageTimestamp: 1_700_000_000,
        },
        {
          key: { ...chat, id: "contact-list" },
          message: { contactsArrayMessage: { contacts: [{ displayName: "Bo Example" }] } },
          messageTimestamp: 1_700_000_001,
        },
        {
          key: { ...chat, id: "ad-reply" },
          message: {
            extendedTextMessage: {
              text: "I saw this ad",
              contextInfo: {
                externalAdReply: {
                  title: "Example offer",
                  body: "Book a visit",
                  sourceUrl: "https://example.com/offer",
                },
              },
            },
          },
          messageTimestamp: 1_700_000_002,
        },
        {
          key: { ...chat, id: "follow-up" },
          message: { conversation: "please introduce them" },
          messageTimestamp: 1_700_000_003,
        },
      ],
    });
    await followUpPrepared.promise;
  } finally {
    await listener.close();
  }
  expect(onMessage).toHaveBeenCalledTimes(1);
  const [message] = onMessage.mock.calls[0]!;
  expect(message.event).toMatchObject({ id: "follow-up", isBatched: true });
  expect(message.payload.body).toBe(
    "<contact>\n<contacts: 1 contact>\nI saw this ad\nplease introduce them",
  );
  expect(message.payload.channelStructuredContext).toMatchObject([
    { type: "contact", payload: { contacts: [{ name: "Ada Example" }] } },
    { type: "contacts", payload: { contacts: [{ name: "Bo Example" }] } },
    {
      type: "external_ad_reply",
      payload: {
        title: "Example offer",
        body: "Book a visit",
        sourceUrl: "https://example.com/offer",
      },
    },
  ]);
});

it("updates WhatsApp timing and drains batches enabled after socket attachment", async () => {
  let cfg: OpenClawConfig = {
    channels: { whatsapp: { allowFrom: ["*"] } },
    messages: { inbound: { debounceMs: 0 } },
  };
  const onMessage = vi.fn<InboxOnMessage>(async () => {});
  const { listener, sock } = await startInboxMonitor(onMessage, { cfg, loadConfig: () => cfg });
  let sequence = 0;
  const enqueue = (text: string) => {
    sequence += 1;
    sock.ev.emit(
      "messages.upsert",
      buildNotifyMessageUpsert({
        id: `hot-debounce-${sequence}`,
        remoteJid: "999@s.whatsapp.net",
        text,
        timestamp: 1_700_000_000 + sequence,
      }),
    );
  };
  const publish = (debounceMs: number) => {
    cfg = { ...cfg, messages: { inbound: { byChannel: { whatsapp: debounceMs } } } };
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  try {
    enqueue("immediate");
    await waitForMessageCalls(onMessage, 1);
    publish(60_000);
    enqueue("first");
    await settleInboundWork();
    expect(onMessage).toHaveBeenCalledTimes(1);
    publish(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await waitForMessageCalls(onMessage, 2);
    enqueue("after disable");
    await waitForMessageCalls(onMessage, 3);
    expect(onMessage.mock.calls.map(([message]) => message.payload.body)).toEqual([
      "immediate",
      "first",
      "after disable",
    ]);
    publish(60_000);
    enqueue("pending at close");
    await settleInboundWork();
    expect(onMessage).toHaveBeenCalledTimes(3);
  } finally {
    await listener.close();
    vi.useRealTimers();
  }
  expect(onMessage).toHaveBeenCalledTimes(4);
  expect(onMessage.mock.calls.at(-1)?.[0].payload.body).toBe("pending at close");
  expect(sock.end).toHaveBeenCalledTimes(1);
});

it.each(["quoted reply", "buffered text"] as const)(
  "keeps group sender batches ordered before another sender's %s",
  async (followUp) => {
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const finalMessagePrepared = createDeferred<void>();
    const { listener, sock } = await startInboxMonitor(onMessage, {
      debounceMs: 60_000,
      durableInboundQueue: queue,
      shouldDebounce: (message) => {
        if (message.event.id === "group-a-fourth") {
          finalMessagePrepared.resolve();
        }
        return !message.quote?.id;
      },
    });
    const third = {
      ...groupMessage("group-b-third", "third", 2, "222"),
      message:
        followUp === "quoted reply"
          ? {
              extendedTextMessage: {
                text: "third",
                contextInfo: {
                  stanzaId: "earlier",
                  participant: "111@s.whatsapp.net",
                  quotedMessage: { conversation: "original" },
                },
              },
            }
          : { conversation: "third" },
    };
    try {
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          groupMessage("group-a-first", "first", 0),
          groupMessage("group-a-second", "second", 1),
          third,
          groupMessage("group-a-fourth", "fourth", 3),
        ],
      });
      await finalMessagePrepared.promise;
    } finally {
      await listener.close();
    }
    expect(
      onMessage.mock.calls.map(([message]) => ({
        body: message.payload.body,
        sender: message.platform.senderJid,
      })),
    ).toEqual([
      { body: "first\nsecond", sender: "111@s.whatsapp.net" },
      { body: "third", sender: "222@s.whatsapp.net" },
      { body: "fourth", sender: "111@s.whatsapp.net" },
    ]);
    expect(await queue.listClaims()).toEqual([]);
    expect(await queue.listPending({ limit: "all" })).toEqual([]);
    expect(sock.readMessages).toHaveBeenCalledTimes(4);
    for (const id of ["group-a-first", "group-a-second", "group-b-third", "group-a-fourth"]) {
      expect(sock.readMessages).toHaveBeenCalledWith([expect.objectContaining({ id })]);
    }
  },
);

it("keeps a sender switch behind an active admission without blocking another conversation", async () => {
  const releaseFirst = createDeferred<void>();
  const firstStarted = createDeferred<void>();
  const otherStarted = createDeferred<void>();
  const onMessage = vi.fn<InboxOnMessage>(async (message) => {
    if (message.payload.body === "first") {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
    if (message.payload.body === "other conversation") {
      otherStarted.resolve();
    }
    await resolveWhatsAppIngressLifecycle(message)?.onAdopted();
  });
  const { listener, sock } = await startInboxMonitor(onMessage, {
    debounceMs: 20,
    shouldDebounce: (message) => message.payload.body === "first",
  });
  try {
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [groupMessage("group-held-first", "first", 0)],
    });
    await firstStarted.promise;
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        groupMessage("group-held-second", "second", 1, "222", "123"),
        groupMessage("group-independent", "other conversation", 2, "222", "456"),
      ],
    });
    await otherStarted.promise;
    await settleInboundWork();
    expect(onMessage.mock.calls.map(([message]) => message.payload.body)).toEqual([
      "first",
      "other conversation",
    ]);
    releaseFirst.resolve();
    await waitForMessageCalls(onMessage, 3);
    expect(onMessage.mock.calls.at(-1)?.[0].payload.body).toBe("second");
  } finally {
    releaseFirst.resolve();
    await listener.close();
  }
});

it("corrects LID history from account-only mapping before a question", async () => {
  const authDir = getAuthDir();
  const cfg: OpenClawConfig = {
    channels: {
      whatsapp: {
        groupPolicy: "open",
        groups: { "*": { requireMention: true } },
        accounts: { default: { authDir } },
      },
    },
  };
  const histories = new Map<string, GroupHistoryEntry[]>();
  const backgroundTasks = new Set<Promise<unknown>>();
  const turns: string[][] = [];
  const handler = createWebOnMessageHandler({
    cfg,
    verbose: false,
    connectionId: "account-only-correction",
    maxMediaBytes: 1024,
    groupHistoryLimit: 1,
    groupHistories: histories,
    groupMemberNames: new Map(),
    backgroundTasks,
    replyLogger: getChildLogger({ module: "account-only-correction" }),
    buildContext: buildChannelInboundEventContext,
    replyResolver: async () => undefined,
    dispatchReplyFromConfig: async ({ ctx }) => {
      turns.push(ctx.InboundHistory?.map((entry) => entry.body) ?? []);
      return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
    },
  });
  const { sock, listener } = await startInboxMonitor(handler, { cfg, debounceMs: 0 });
  sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue(null);
  const emit = async (message: proto.IWebMessageInfo) => {
    sock.ev.emit("messages.upsert", { type: "notify", messages: [message] });
    await waitForInboundWorkDrained();
  };
  try {
    const original = groupMessage("account-original", "Thursday", 0);
    await emit({ ...original, key: { ...original.key, participant: "88000000001@lid" } });
    expect([...histories.values()].flat()).toEqual([
      expect.objectContaining({
        id: "account-original",
        senderJid: "88000000001@lid",
        body: "Thursday",
      }),
    ]);
    expect([...histories.values()].flat()[0]?.senderE164).toBeFalsy();
    await fs.writeFile(
      path.join(authDir, "lid-mapping-88000000001_reverse.json"),
      JSON.stringify("+15550101001"),
    );
    for (const [i, sender] of ["15550101002", "15550101001"].entries()) {
      await emit({
        ...groupMessage("account-edit-" + i, "", i + 1, sender),
        message: {
          protocolMessage: {
            type: 14,
            key: { id: "account-original" },
            editedMessage: { conversation: i ? "Friday" : "Wrong member" },
          },
        },
      });
      expect
        .soft([...histories.values()].flat().map((row) => row.body))
        .toEqual([i ? "Friday" : "Thursday"]);
      expect(turns).toEqual([]);
    }
    await emit({
      ...groupMessage("account-question", "", 4, "222"),
      message: {
        extendedTextMessage: {
          text: "Which day? @123",
          contextInfo: { mentionedJid: ["123@s.whatsapp.net"] },
        },
      },
    });
  } finally {
    await listener.close();
    await Promise.allSettled(backgroundTasks);
  }
  expect(turns).toEqual([["Friday"]]);
});
