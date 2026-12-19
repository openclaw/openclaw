import type { Message } from "grammy/types";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  importPluginStateEntriesForDoctorForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { beforeEach, describe, expect, it } from "vitest";
import { resolveTelegramMessageThreadSpec, withResolvedTelegramForumFlag } from "./bot/helpers.js";
import { adoptTelegramDmTopicUpdate, createTelegramDmTopicAdoptState } from "./dm-topic-adopt.js";
import {
  resolveTelegramMessageCachePersistentScopeKey,
  type PersistedTelegramMessageCacheValue,
} from "./message-cache-persistence.js";
import { buildTelegramReplyChain, createTelegramMessageCache } from "./message-cache.js";
import { photo, useMessageCacheFixture } from "./message-cache.test-support.js";
import { resetTelegramMessageCacheForTest as resetCache } from "./runtime.test-support.js";
type Cache = ReturnType<typeof createTelegramMessageCache>;
type PersistedValue = Omit<
  PersistedTelegramMessageCacheValue,
  "version" | "threadBinding" | "promptContextProjection"
> & {
  version?: number;
  threadBinding?: unknown;
  promptContextProjection?: unknown;
};

const sender = (id: number, first_name: string, is_bot = false) => ({ id, is_bot, first_name });
const accountId = "default";
const chatId = 7;

function message(message_id: number, firstName: string, overrides: Record<string, unknown> = {}) {
  const { chat, date, from, ...rest } = overrides;
  return {
    chat: chat ?? { id: 7, type: "private", first_name: firstName },
    message_id,
    date: date ?? 1_736_371_600 + message_id,
    from: from ?? sender(1, firstName),
    ...rest,
  } as Message;
}

const botMessage = (messageId: number, text: string, overrides: Record<string, unknown> = {}) =>
  message(messageId, "OpenClaw", {
    text,
    from: sender(999, "OpenClaw", true),
    ...overrides,
  });

function expectProjection(
  node: Awaited<ReturnType<Cache["get"]>>,
  marker: ReturnType<typeof projection>,
  kind: "valid" | "invalid" = "valid",
) {
  expect(node?.promptContextProjectionMarker).toEqual(
    kind === "valid"
      ? { kind, projection: marker }
      : { kind, transcriptMessageId: marker.transcriptMessageId },
  );
}

const reply = (id: number, name: string, reply_to_message: Message, fields = {}) =>
  message(id, name, { reply_to_message, ...fields });

const projection = (transcriptMessageId: string) => ({
  transcriptMessageId,
  partIndex: 0,
  finalPart: true,
});

describe("telegram message cache", () => {
  const fixture = useMessageCacheFixture("telegram-cache-");
  let store: PluginStateKeyedStore<PersistedValue>;
  let cache: Cache;
  const scopeKey = resolveTelegramMessageCachePersistentScopeKey("default");
  const key = (messageId: string) => `${scopeKey}:default:7:${messageId}`;
  const record = (msg: Message, overrides: Partial<Parameters<Cache["record"]>[0]> = {}) =>
    cache.record({ accountId, chatId, msg, ...overrides });
  const get = (messageId: string) => cache.get({ accountId, chatId, messageId });
  const replyChain = (msg: Message, targetChat = chatId) =>
    buildTelegramReplyChain({ cache, accountId, chatId: targetChat, msg });
  function reopen(resetStore = false) {
    resetCache();
    if (resetStore) {
      resetPluginStateStoreForTests();
    }
    cache = createTelegramMessageCache();
  }
  function reloadGet(id: string) {
    reopen(true);
    return get(id);
  }
  async function updateRow(id: string, fields: Partial<PersistedValue>) {
    await store.register(key(id), { ...(await store.lookup(key(id)))!, ...fields });
  }

  beforeEach(() => {
    store = fixture.store<PersistedValue>();
    cache = createTelegramMessageCache();
  });

  it.each([false, true])(
    "keeps private topic history separate across reopen (topic=%s)",
    async (isDmTopic) => {
      const thread = { scope: "dm", id: 77 } as const;
      const row = (id: number, topic: boolean) =>
        message(id, "Ada", {
          text: String(id),
          message_thread_id: thread.id,
          ...(topic ? { is_topic_message: true } : {}),
        });
      for (const id of [78, 79, 80, 81, 82, 83]) {
        const local = id % 2 === 0;
        const topic = local ? isDmTopic : !isDmTopic;
        await record(
          id === 80
            ? botMessage(id, "Sent", {
                message_thread_id: thread.id,
                reply_to_message: row(79, !topic),
              })
            : row(id, topic),
          { providerObservedThread: thread, ...(id === 80 ? { confirmedDmTopic: topic } : {}) },
        );
      }
      const scope = { accountId, chatId, threadId: thread.id, isDmTopic };
      const ids = (nodes: Awaited<ReturnType<Cache["around"]>>) =>
        nodes.map((node) => node.messageId);
      for (const restarted of [false, true]) {
        if (restarted) {
          reopen(true);
        }
        expect(ids(await cache.recentBefore({ ...scope, messageId: "84", limit: 1 }))).toEqual([
          "82",
        ]);
        expect(ids(await cache.around({ ...scope, messageId: "80", before: 1, after: 1 }))).toEqual(
          ["78", "80", "82"],
        );
        expect(await cache.around({ ...scope, messageId: "81", before: 1, after: 1 })).toEqual([]);
        const linked = (target: number) =>
          reply(84, "Ada", row(target, target === 80 ? isDmTopic : !isDmTopic), {
            message_thread_id: thread.id,
            ...(isDmTopic ? { is_topic_message: true } : {}),
          });
        expect(ids(await replyChain(linked(80)))).toEqual(["80"]);
        expect(await replyChain(linked(81))).toEqual([]);
      }
    },
  );

  it("keeps a same-second caption edit across restart and replay of the original", async () => {
    const original = message(8, "Ada", { caption: "Old", photo: photo("photo-1") });
    const edited = (caption: string) =>
      message(8, "Ada", { caption, photo: photo("photo-1"), edit_date: original.date });
    await store.register(key("8"), { version: 1, sourceMessage: original, historyEligible: true });
    expect((await reloadGet("8"))?.body).toBe("Old");
    await record(edited("New"), { editUpdateId: 12 });
    reopen(true);
    await record(edited("Earlier"), { editUpdateId: 11 });
    await record(original);
    expect((await get("8"))?.body).toBe("New");
  });

  it("persists resolved media with its source message and drops it when the media changes", async () => {
    await record(message(9000, "Kesava", { photo: photo("photo-1") }));
    const media = {
      id: "saved-photo.png",
      fileUniqueId: "photo-1-unique",
      size: 4,
      savedAt: 1_736_380_700_000,
      kind: "image" as const,
      contentType: "image/png",
    };
    await cache.recordResolvedMedia({
      accountId,
      chatId,
      messageId: "9000",
      media,
    });
    expect((await reloadGet("9000"))?.resolvedMedia).toMatchObject(media);

    await record(message(9000, "Kesava", { photo: photo("photo-2") }));
    expect((await get("9000"))?.resolvedMedia).toBeUndefined();
  });

  it("resolves external reply references only from the same chat without inventing message bodies", async () => {
    const chat = { id: -1001, type: "supergroup", title: "Local group" };
    await record(message(9, "Ada", { chat, text: "Local body" }), { chatId: chat.id });
    const reference = (peerId: number, messageId: number) =>
      message(11, "Ada", {
        chat,
        external_reply: {
          origin: {
            type: "chat",
            date: 1_736_371_609,
            sender_chat: { ...chat, id: peerId },
          },
          chat: { ...chat, id: peerId },
          message_id: messageId,
        },
      });

    expect(await replyChain(reference(-1002, 9), chat.id)).toEqual([]);
    expect(await replyChain(reference(chat.id, 8), chat.id)).toEqual([]);
    expect(await replyChain(reference(chat.id, 9), chat.id)).toMatchObject([
      { messageId: "9", body: "Local body" },
    ]);
  });

  it.each([true, false])(
    "restores a v1 private receipt using the wire topic flag (%s)",
    async (flagged) => {
      const threadSpec = { scope: "dm", id: 77 } as const;
      const fields = { message_thread_id: 77, ...(flagged && { is_topic_message: true }) };
      const original = botMessage(80, "Sent", fields);
      await store.register(key("80"), {
        version: 1,
        sourceMessage: original,
        threadBinding: { kind: "provider-observed-v1", threadSpec },
        historyEligible: true,
        botUserId: 999,
      });
      reopen(true);
      const scope = { accountId, chatId, threadId: 77, messageId: "80", before: 1, after: 1 };
      const current = await cache.around({ ...scope, isDmTopic: flagged });
      expect(current.map((node) => node.messageId)).toEqual(["80"]);
      expect(await cache.around({ ...scope, isDmTopic: !flagged })).toEqual([]);
      const linked = await replyChain(reply(81, "Ada", original, fields));
      expect(linked.map((node) => node.messageId)).toEqual(["80"]);
      const other = reply(82, "Ada", original, {
        message_thread_id: 77,
        ...(!flagged && { is_topic_message: true }),
      });
      expect(await replyChain(other)).toEqual([]);
    },
  );

  it("retains an adopted DM root after the transient topic marker is gone", async () => {
    const state = createTelegramDmTopicAdoptState();
    const created = message(7, "Ada", {
      message_thread_id: 7,
      is_topic_message: true,
      forum_topic_created: { name: "Builds", icon_color: 0 },
    });
    const root = message(8, "Ada", { text: "First" });
    adoptTelegramDmTopicUpdate({ message: created }, state);
    expect(adoptTelegramDmTopicUpdate({ message: root }, state)).toBe(7);
    const normalized = withResolvedTelegramForumFlag(root, false);
    const thread = resolveTelegramMessageThreadSpec(normalized);
    expect(thread).toEqual({ scope: "dm", id: 7 });
    await record(normalized, { providerObservedThread: thread });
    expect(resolveTelegramMessageThreadSpec(normalized)).toEqual(thread);
    const recovered = await reloadGet("8");
    expect(recovered?.body).toBe("First");
    expect(recovered?.sourceMessage.message_thread_id).toBeUndefined();
    expect(recovered?.sourceMessage.is_topic_message).toBeUndefined();
    expect(recovered?.threadBinding).toMatchObject({
      threadSpec: { scope: "dm", id: 7 },
      confirmedDmTopic: true,
    });
  });

  it("keeps DM topic confirmation on the edited message without lending it to a quote", async () => {
    const thread = { scope: "dm", id: 77 } as const;
    const quote = message(7, "Ada", { message_thread_id: thread.id, text: "Earlier" });
    await record(botMessage(8, "Sent", { message_thread_id: thread.id, reply_to_message: quote }), {
      providerObservedThread: thread,
      confirmedDmTopic: true,
    });
    await record(
      botMessage(8, "Edited", { message_thread_id: thread.id, edit_date: 1_736_380_720 }),
      {
        providerObservedThread: thread,
      },
    );
    const edited = await reloadGet("8");
    expect(edited?.threadBinding?.confirmedDmTopic).toBe(true);
    expect(edited?.sourceMessage.is_topic_message).toBeUndefined();
    expect(edited?.body).toBe("Edited");
    const quoted = await get("7");
    expect(quoted?.threadId).toBe("77");
    expect(quoted?.threadBinding?.confirmedDmTopic).toBeUndefined();
    await record(botMessage(8, "Moved", { message_thread_id: 88, edit_date: 1_736_380_721 }), {
      providerObservedThread: { scope: "dm", id: 88 },
    });
    expect((await reloadGet("8"))?.threadBinding?.confirmedDmTopic).toBeUndefined();
  });

  it("prefers exact stored ancestors over stale embedded content and topic metadata", async () => {
    await record(
      message(8, "Ada", {
        caption: "Corrected photo",
        photo: photo("photo-2"),
        edit_date: 1_736_380_720,
      }),
      { providerObservedThread: { scope: "none" } },
    );
    const stale = reply(8, "Ada", message(7, "Lin", { text: "Stale ancestry" }), {
      caption: "Stale photo",
      photo: photo("photo-1"),
      message_thread_id: 77,
    });
    const chain = await replyChain(
      reply(10, "Grace", reply(9, "Lin", stale), { message_thread_id: 77 }),
    );
    expect(chain.map((node) => node.messageId)).toEqual(["9", "8"]);
    expect(chain[1]).toMatchObject({
      body: "Corrected photo",
      mediaRef: "telegram:file/photo-2",
    });
    expect(chain[1]?.threadId).toBeUndefined();
    expect(chain[1]?.replyToId).toBeUndefined();
  });

  it("does not borrow local message identities from cross-chat embedded replies", async () => {
    await record(message(8, "Ada", { text: "Unrelated local message" }));
    const foreign = message(8, "Ada", {
      chat: { id: -1002, type: "supergroup", title: "Other chat" },
      text: "Foreign snapshot",
    });
    const chain = await replyChain(reply(10, "Grace", reply(9, "Lin", foreign)));
    expect(chain.map((node) => node.messageId)).toEqual(["9"]);
  });

  it("treats the forum topic service link as no reply and stops ancestry before it", async () => {
    const forum = { id: -1003, type: "supergroup", title: "Forum", is_forum: true };
    const topicRoot = message(202, "Ada", {
      chat: forum,
      message_thread_id: 202,
      forum_topic_created: { name: "Models", icon_color: 7_322_096 },
    });
    const inTopic = (id: number, fields: Record<string, unknown>) =>
      message(id, "Ada", {
        chat: forum,
        message_thread_id: 202,
        is_topic_message: true,
        ...fields,
      });
    const earlier = botMessage(250, "Earlier answer", {
      chat: forum,
      message_thread_id: 202,
      is_topic_message: true,
      reply_to_message: topicRoot,
    });

    expect(
      await replyChain(inTopic(300, { text: "Plain", reply_to_message: topicRoot }), forum.id),
    ).toEqual([]);
    const chain = await replyChain(
      inTopic(301, { text: "About that", reply_to_message: earlier }),
      forum.id,
    );
    expect(chain.map((node) => node.messageId)).toEqual(["250"]);
  });

  it("persists prompt-context projection provenance across cache restart", async () => {
    const marker = projection("assistant-projection-restart");
    const text = "  indented\nnext  \n";
    const live = await record(botMessage(9125, text), {
      botUserId: 999,
      promptContextProjection: marker,
    });
    expect(live.body).toBe(text);

    reopen();
    const reloaded = await get("9125");
    expect(reloaded?.body).toBe(text);
    expectProjection(reloaded, marker);

    const editedText = "Edited projection";
    const edited = await record(botMessage(9125, editedText, { edit_date: 1_736_380_730 }));
    const expected = {
      body: editedText,
      promptContextProjectionMarker: { kind: "valid", projection: marker },
    };
    expect(edited).toMatchObject(expected);
    expect(await reloadGet("9125")).toMatchObject(expected);
    await updateRow("9125", { promptContextProjection: { ...marker, partIndex: -1 } });
    reopen();
    expectProjection(await get("9125"), marker, "invalid");

    await record(botMessage(9125, "Edited malformed projection", { edit_date: 1_736_380_731 }));
    expect((await store.lookup(key("9125")))?.promptContextProjection).toEqual({
      transcriptMessageId: marker.transcriptMessageId,
    });

    expectProjection(await reloadGet("9125"), marker, "invalid");
  });

  it("recognizes projected messages sent on behalf of a Telegram Business account", async () => {
    const marker = projection("assistant-business-projection");
    const businessMessage = message(9128, "Business User", {
      text: "Business reply",
      from: sender(700, "Business User"),
      sender_business_bot: sender(42, "OpenClaw", true),
    });
    expectProjection(
      await record(businessMessage, { botUserId: 42, promptContextProjection: marker }),
      marker,
    );
    expectProjection(await reloadGet("9128"), marker);

    await updateRow("9128", { botUserId: 99 });
    expect((await reloadGet("9128"))?.promptContextProjectionMarker).toBeUndefined();
  });

  it.each([
    ["projected row first", ["projected", "parent"]],
    ["embedding parent first", ["parent", "projected"]],
  ])("keeps projected bot provenance when hydrating $0", async (_name, order) => {
    const marker = projection("assistant-embedded-order");
    const bot = botMessage(9130, "Projected answer");
    const values: Record<string, PersistedValue> = {
      projected: { version: 1, sourceMessage: bot, promptContextProjection: marker },
      parent: { version: 1, sourceMessage: reply(9131, "Nora", bot) },
    };
    importPluginStateEntriesForDoctorForTests(
      "telegram",
      fixture.options(),
      order.map((name, index) => {
        const value = values[name]!;
        return { key: key(String(value.sourceMessage.message_id)), value, createdAt: 1000 + index };
      }),
    );

    expectProjection(await get("9130"), marker);
  });

  it("ignores persisted projection metadata on inbound messages", async () => {
    await store.register(key("9140"), {
      version: 1,
      sourceMessage: message(9140, "Nora", { text: "Inbound text" }),
      promptContextProjection: projection("must-not-be-trusted"),
    });

    expect((await get("9140"))?.promptContextProjectionMarker).toBeUndefined();
  });

  it("ignores unversioned cache rows without rewriting them", async () => {
    const persisted = {
      sourceMessage: botMessage(9126, "Pre-projection state message"),
      promptContextProjection: projection("must-not-be-inferred"),
      threadBinding: { kind: "provider-observed-v1", threadId: "77" },
      threadId: "77",
    };
    await store.register(key("9126"), persisted);

    reopen();
    await expect(get("9126")).resolves.toBeNull();
    await expect(store.lookup(key("9126"))).resolves.toEqual(persisted);
  });

  it("does not partially parse malformed persisted thread ids", async () => {
    await record(message(9126, "Nora", { date: 1_736_389_126, text: "State topic message" }), {
      threadId: 100,
    });

    await updateRow("9126", { threadId: "0x64" });

    reopen();
    expect(
      await cache.recentBefore({ accountId, chatId, messageId: "9127", threadId: 100, limit: 10 }),
    ).toEqual([]);
  });

  it("does not use unsafe message ids as recent-before cutoffs", async () => {
    await record(message(9124, "Nora", { date: 1_736_380_700, text: "State message" }));
    expect(
      await cache.recentBefore({ accountId, chatId, messageId: "9007199254740992", limit: 10 }),
    ).toEqual([]);
  });
});
