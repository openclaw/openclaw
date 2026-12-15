import { proto } from "baileys";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { expect, it, vi } from "vitest";
import { createMonitorContext } from "./auto-reply/monitor/monitor.test-support.js";
import { createWebOnMessageHandler } from "./auto-reply/monitor/on-message.js";
import { createWhatsAppDurableInboundQueue } from "./inbound/durable-receive.js";
import { resolveWhatsAppIngressLifecycle } from "./inbound/ingress-lifecycle.js";
import {
  buildNotifyMessageUpsert,
  DEFAULT_ACCOUNT_ID,
  installWebMonitorInboxUnitTestHooks,
  settleInboundWork,
  startInboxMonitor,
  waitForInboundWorkDrained,
  waitForMessageCalls,
  type InboxOnMessage,
} from "./monitor-inbox.test-harness.js";
import { lookupInboundMessageMeta, lookupInboundMessageMetaForTarget } from "./quoted-message.js";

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

function revoke(id: string, target: string, group: string, n: number, sender = "111") {
  return {
    ...groupMessage(id, "", n, sender, group),
    message: { protocolMessage: { type: 0, key: { id: target } } },
  };
}

it("preserves buffered DM edits and withdrawals across a failed callback and restart", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
  const options = { debounceMs: 500, durableInboundQueue: queue };
  const onMessage = vi.fn<InboxOnMessage>(async () => {}).mockRejectedValueOnce(new Error("retry"));
  const { listener, sock } = await startInboxMonitor(onMessage, options);
  const direct = (id: string, n: number, message: proto.IMessage) => ({
    key: { remoteJid: "999@s.whatsapp.net", fromMe: false, id },
    messageTimestamp: 1_700_000_000 + n,
    message: proto.Message.fromObject(message),
  });
  try {
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        direct("a", 0, { conversation: "old answer" }),
        direct("b", 1, { conversation: "withdrawn" }),
        direct("revision", 2, {
          editedMessage: {
            message: {
              protocolMessage: {
                type: 14,
                key: { id: "a" },
                editedMessage: { conversation: "corrected" },
              },
            },
          },
        }),
        direct("withdraw", 3, { protocolMessage: { type: 0, key: { id: "b" } } }),
        direct("c", 4, { conversation: "survivor" }),
      ],
    });
    await waitForInboundWorkDrained();
  } finally {
    await listener.close();
  }
  expect(onMessage).toHaveBeenCalledTimes(1);
  expect(sock.readMessages).not.toHaveBeenCalled();
  expect(await queue.listPending({ limit: "all" })).toHaveLength(5);

  vi.setSystemTime(Date.now() + 3_000);
  const retry = await startInboxMonitor(onMessage, options);
  try {
    await waitForInboundWorkDrained();
  } finally {
    await retry.listener.close();
  }
  expect(onMessage.mock.calls.map(([msg]) => msg.payload.body)).toEqual([
    "corrected\nsurvivor",
    "corrected\nsurvivor",
  ]);
  expect(retry.sock.readMessages).toHaveBeenCalledTimes(5);
  expect(await queue.listPending({ limit: "all" })).toEqual([]);
  expect(await queue.listClaims()).toEqual([]);
});

it.each([
  ["555@lid", "999@s.whatsapp.net"],
  ["999@s.whatsapp.net", "555@lid"],
])("updates buffered DM quotes from %s when revisions arrive on %s", async (original, revision) => {
  const onMessage = vi.fn<InboxOnMessage>(async () => {});
  const { listener, sock } = await startInboxMonitor(onMessage, { debounceMs: 500 });
  sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue("999@s.whatsapp.net");
  const direct = (remoteJid: string, id: string, message: proto.IMessage) => ({
    key: { remoteJid, fromMe: false, id },
    message: proto.Message.fromObject(message),
  });
  try {
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        direct(original, "edit-me", { conversation: "old" }),
        direct(original, "drop-me", { conversation: "withdrawn" }),
        direct("888@s.whatsapp.net", "other", {
          protocolMessage: { type: 0, key: { id: "edit-me" } },
        }),
        direct(revision, "edit", {
          protocolMessage: {
            type: 14,
            key: { id: "edit-me" },
            editedMessage: { conversation: "corrected" },
          },
        }),
        direct(revision, "drop", { protocolMessage: { type: 0, key: { id: "drop-me" } } }),
      ],
    });
    await waitForInboundWorkDrained();
  } finally {
    await listener.close();
  }
  expect(onMessage.mock.calls.map(([msg]) => msg.payload.body)).toEqual(["corrected"]);
  const quote = (id: string) =>
    lookupInboundMessageMetaForTarget(DEFAULT_ACCOUNT_ID, "999@s.whatsapp.net", id);
  expect([quote("edit-me")?.remoteJid, quote("edit-me")?.body, quote("drop-me")]).toEqual([
    original,
    "corrected",
    undefined,
  ]);
});

function tagged(text: string): proto.IMessage {
  return {
    extendedTextMessage: { text, contextInfo: { mentionedJid: ["123@s.whatsapp.net"] } },
  };
}

it.each([undefined, true])(
  "preserves group edit IDs and gates withdrawals (receiveGroupRevokes: %s)",
  async (receiveGroupRevokes) => {
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    const { sock, listener } = await startInboxMonitor(onMessage, {
      debounceMs: 0,
      receiveGroupRevokes,
    });
    try {
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          groupMessage("original", "draft", 0),
          {
            ...groupMessage("edit-event", "", 1),
            message: {
              protocolMessage: {
                type: 14,
                key: { id: "original" },
                editedMessage: tagged("updated @123"),
              },
            },
          },
          groupMessage("newer", "keep this detail", 2),
          revoke("withdraw-event", "original", "123", 3),
        ],
      });
      await waitForInboundWorkDrained();
    } finally {
      await listener.close();
    }
    expect(
      onMessage.mock.calls.map(([{ event, payload }]) => [
        event.id,
        event.isEdit,
        payload.body,
        event.revision,
      ]),
    ).toEqual([
      ["original", undefined, "draft", undefined],
      ["original", true, "updated @123", "edit"],
      ["newer", undefined, "keep this detail", undefined],
      ...(receiveGroupRevokes ? [["original", undefined, "", "revoke"]] : []),
    ]);
  },
);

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
  const onMessage = vi.fn(handler);
  const { sock, listener } = await startInboxMonitor(onMessage, { cfg });
  try {
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        message("control", "401", tagged("control @123"), 0),
        message("withdraw", "404", tagged("withdrawn @123"), 0),
        revoke("withdraw-event", "withdraw", "404", 1),
        revoke("other-author", "control", "401", 1, "222"),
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
  expect(onMessage.mock.calls.some(([msg]) => msg.event.revision === "revoke")).toBe(false);
  expect(lookupInboundMessageMeta(DEFAULT_ACCOUNT_ID, "404@g.us", "withdraw")).toBeUndefined();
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
    receiveGroupRevokes: true,
    cfg,
    debounceMs: 60_000,
    shouldDebounce: (msg) => msg.event.id !== "control",
  });
  const text = "corrected @123";
  const editedMessage = tagged(text);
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
        groupMessage("withdrawn", "obsolete", 2),
        groupMessage("next-sibling", "and this one", 3),
        edit("unmatched-edit", 4, "missing", editedMessage),
        revoke("withdraw-event", "withdrawn", "123", 5),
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

it.each(["single", "blocked", "broadcast"])(
  "recovers only the accepted mentioned edit after losing quiet group history (%s)",
  async (route) => {
    const durableInboundQueue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const edit = (
      id: string,
      target: string,
      editedMessage: proto.IMessage = tagged("Friday @123"),
    ) => ({
      ...groupMessage(id, "", 1),
      message: {
        protocolMessage: { type: 14, key: { id: target }, editedMessage },
      },
    });
    const recovered: unknown[] = [];
    const queued = route !== "broadcast";
    const blocked = route === "blocked";
    const blockedResult = {
      beforeAgentRunBlocked: true,
      queuedFinal: true,
      counts: { final: 1, block: 0, tool: 0 },
    };
    const question = (id: string, n: number) => ({
      ...groupMessage(id, "", n, "222"),
      message: tagged("When @123?"),
    });
    const afterBlocks: string[] = [];
    const followups: unknown[] = [];
    const arrivals: string[] = [];
    for (const restart of [false, true]) {
      const broadcast = route === "broadcast" && restart;
      const cfg: OpenClawConfig = {
        channels: { whatsapp: { groupPolicy: "open" } },
        agents:
          route === "broadcast"
            ? { entries: { alice: {}, ...(restart && { bob: {} }) } }
            : undefined,
        bindings: broadcast ? [{ agentId: "alice", match: { channel: "whatsapp" } }] : undefined,
        broadcast: broadcast
          ? { "whatsapp:123@g.us": { agents: ["bob", "alice"], maxRounds: 2, maxTurns: 4 } }
          : undefined,
      };
      const context = createMonitorContext();
      const until = new AbortController();
      let currentNote: (() => string) | undefined;
      const handler = createWebOnMessageHandler({
        ...context,
        cfg,
        buildContext: buildChannelInboundEventContext,
        groupHistoryLimit: 20,
        dispatchReplyFromConfig: async ({ ctx, dispatcher, replyOptions }) => {
          const history = replyOptions!.pendingGroupHistory!;
          if (ctx.MessageSid === "question") {
            const rows = ctx.InboundHistory!;
            const note = rows[0]!;
            if (restart && blocked) {
              currentNote = () => note.body;
              await replyOptions!.turnAdoptionLifecycle!.onAdopted();
              return blockedResult;
            }
            const save = () =>
              history.capture!({
                entries: rows.map((row) => ({
                  sender: row.sender,
                  senderIds: history.senders.get(row)!,
                  parts: [{ id: row.messageId, body: read(row) }],
                })),
              });
            const read = history.retainQueuedRows!(() => rows, until.signal, save);
            currentNote = () => read(note);
            await save();
            replyOptions!.turnAdoptionLifecycle!.onDeferred!();
          } else if (ctx.MessageSid === "next") {
            afterBlocks.push(...(ctx.InboundHistory ?? []).map((row) => row.body));
            await replyOptions!.turnAdoptionLifecycle!.onAdopted();
          } else if (restart && ctx.MessageSid !== "original") {
            followups.push([ctx.AgentId, ctx.InboundHistory ?? [], history]);
          } else if (restart) {
            recovered.push([
              ctx.SessionKey?.split(":")[1],
              ctx.MessageSid,
              ctx.RawBody,
              (ctx.InboundHistory ?? []).map((row) => row.body),
            ]);
            await replyOptions!.turnAdoptionLifecycle?.onAdopted();
            if (blocked) {
              return blockedResult;
            }
            if (broadcast && ctx.AgentId === "alice") {
              dispatcher.sendFinalReply({ text: "@bob can you confirm?" });
            }
          } else {
            await history.capture!({ entries: [] });
            replyOptions!.turnAdoptionLifecycle!.onDeferred!();
          }
          return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
        },
      });
      const { sock, listener } = await startInboxMonitor(
        async (msg) => {
          if (restart && msg.event.isEdit && msg.event.id) {
            arrivals.push(msg.event.id);
          }
          await handler(msg);
        },
        { cfg, durableInboundQueue, debounceMs: 0 },
      );
      try {
        if (restart) {
          await waitForInboundWorkDrained();
        }
        sock.ev.emit("messages.upsert", {
          type: "notify",
          messages: restart
            ? [edit("unmatched", "missing"), ...(blocked ? [question("next", 3)] : [])]
            : [
                groupMessage("original", "Thursday", 0),
                ...(blocked ? [groupMessage("sibling", "Dock 7", 0)] : []),
                ...(queued ? [question("question", 1)] : []),
                edit("accepted", "original"),
              ],
        });
        await waitForInboundWorkDrained();
        if (queued) {
          if (!restart) {
            sock.ev.emit("messages.upsert", {
              type: "notify",
              messages: [edit("quiet", "original", { conversation: "Saturday" })],
            });
            await waitForInboundWorkDrained();
          }
          expect(currentNote?.()).toBe("Saturday");
        }
        expect(await durableInboundQueue.listClaims()).toHaveLength(
          Number(queued && !(restart && blocked)) + Number(!restart),
        );
      } finally {
        until.abort();
        await listener.close();
        await Promise.allSettled(context.backgroundTasks);
      }
    }
    const agent = route === "broadcast" ? "alice" : "main";
    if (blocked) {
      expect(afterBlocks).toEqual(["Saturday", "Dock 7"]);
    }
    expect({ arrivals: arrivals.toSorted(), recovered, followups }).toEqual({
      arrivals: ["missing", "original"],
      recovered: [[agent, "original", "Friday @123", blocked ? ["Dock 7"] : []]],
      followups: route === "broadcast" ? [["alice", [], undefined]] : [],
    });
  },
);

it.each([false, true])("handles queued edits (withdraw: %s)", async (withdraw) => {
  const cfg: OpenClawConfig = {
    channels: {
      whatsapp: {
        groupPolicy: "allowlist",
        groupAllowFrom: ["+123", "+111", "+222"],
        groups: { "501@g.us": { requireMention: true }, "502@g.us": { requireMention: true } },
      },
    },
  };
  let current = cfg;
  const until = new AbortController();
  let read = () => "";
  let readId: () => string | undefined = () => undefined;
  const turns: Array<[string | undefined, string[]]> = [];
  const backgroundTasks = new Set<Promise<unknown>>();
  const handler = createWebOnMessageHandler({
    cfg,
    buildContext: buildChannelInboundEventContext,
    replyLogger: getChildLogger({ module: "linked-group-edit-test" }),
    verbose: false,
    connectionId: "linked-group-edit",
    loadConfig: () => current,
    maxMediaBytes: 1024,
    groupHistoryLimit: 10,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    backgroundTasks,
    replyResolver: async () => undefined,
    dispatchReplyFromConfig: async ({ ctx, replyOptions }) => {
      if (ctx.MessageSid === "mention-502") {
        const entries = ctx.InboundHistory!;
        const readBody = replyOptions!.pendingGroupHistory!.retainQueuedRows!(
          () => entries,
          until.signal,
        );
        read = () => readBody(entries[0]!);
        readId = () => entries[0]!.messageId;
      }
      turns.push([ctx.MessageSid, ctx.InboundHistory?.map((entry) => entry.body) ?? []]);
      return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
    },
  });
  const { sock, listener } = await startInboxMonitor(
    async (msg) => {
      if (msg.payload.body === "Denied") {
        expect(msg.admission.ingress.admission).toBe("dispatch");
        current = { channels: { whatsapp: { groupPolicy: "disabled" } } };
      } else if (msg.payload.body === "Removed group") {
        expect(msg.admission.senderAccess.allowed).toBe(true);
        current = {
          channels: {
            whatsapp: {
              ...cfg.channels!.whatsapp,
              groups: { "501@g.us": { requireMention: true } },
            },
          },
        };
      }
      try {
        await handler(msg);
      } finally {
        current = cfg;
      }
    },
    { cfg, loadConfig: () => current, debounceMs: 0, receiveGroupRevokes: true },
  );
  try {
    for (const [sender, group] of [
      ["123", "501"],
      ["111", "502"],
    ]) {
      const original = groupMessage("original", "The delivery is Thursday.", 0, sender, group);
      original.key.fromMe = sender === "123";
      sock.ev.emit("messages.upsert", { type: "notify", messages: [original] });
      await waitForInboundWorkDrained();
      const edit = async (day: string, participant = original.key.participant) => {
        sock.ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              ...original,
              key: { ...original.key, participant, id: "edit-" + day },
              message: {
                editedMessage: {
                  message: {
                    protocolMessage: {
                      type: 14,
                      key: original.key,
                      editedMessage: day.includes("@123") ? tagged(day) : { conversation: day },
                    },
                  },
                },
              },
            },
          ],
        });
        await waitForInboundWorkDrained();
      };
      await edit("The delivery is Friday.");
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
            message: tagged("@123 what is the delivery day?"),
          },
        ],
      });
      await waitForInboundWorkDrained();
      if (group === "502") {
        await edit("Removed group");
        expect([
          read(),
          lookupInboundMessageMeta(DEFAULT_ACCOUNT_ID, "502@g.us", "original")?.body,
        ]).toEqual(["The delivery is Friday.", "The delivery is Friday."]);
        await edit("Denied");
        await edit("Wrong sender", "222@s.whatsapp.net");
        expect(read()).toBe("The delivery is Friday.");
        await edit("Saturday");
        expect(read()).toBe("Saturday");
        await edit("Monday @123");
        expect(read()).toBe("Monday @123");
        if (withdraw) {
          expect(readId()).toBe("original");
          sock.ev.emit("messages.upsert", {
            type: "notify",
            messages: [revoke("queued-revoke", "original", "502", 10)],
          });
          await waitForInboundWorkDrained();
          expect(read()).toBe("");
          expect(readId()).toBeUndefined();
        }
        until.abort();
        await edit("Sunday");
        expect(lookupInboundMessageMeta(DEFAULT_ACCOUNT_ID, "502@g.us", "original")?.body).toBe(
          withdraw ? undefined : "Monday @123",
        );
      }
    }
  } finally {
    await listener.close();
    await Promise.allSettled(backgroundTasks);
  }
  expect(turns).toEqual([
    ["mention-501", ["The delivery is Friday."]],
    ["mention-502", ["The delivery is Friday."]],
    ["original", []],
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
