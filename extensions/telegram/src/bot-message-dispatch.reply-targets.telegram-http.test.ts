import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import type { Message } from "grammy/types";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { createStatusReactionController } from "openclaw/plugin-sdk/channel-feedback";
import { resolveGroupThreadMentionFacts } from "openclaw/plugin-sdk/channel-inbound";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime";
import {
  getSessionEntry,
  patchSessionEntry,
  sessionDeliveryOrigin,
} from "openclaw/plugin-sdk/session-store-runtime";
import { readVisibleSessionTranscriptMessageEntries } from "openclaw/plugin-sdk/session-transcript-runtime";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTelegramDispatchHttpFixture,
  telegramReplyId,
} from "./bot-message-dispatch.telegram-http.test-support.js";
import type { TelegramDraftStream } from "./draft-stream.js";
import { resolveProviderObservedTelegramThreadSpec } from "./message-cache-codec.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { reactMessageTelegram } from "./send.js";
import { resolveTelegramTestUpload } from "./send.telegram-http.test-support.js";
import { wasSentByBot } from "./sent-message-cache.js";

const observers = vi.hoisted(() => ({
  draftStream: vi.fn<(stream: TelegramDraftStream) => void>(),
  recordOutbound:
    vi.fn<
      (
        params: Parameters<
          typeof import("./outbound-message-context.js").recordOutboundMessageForPromptContext
        >[0],
      ) => Promise<void>
    >(),
}));
vi.mock("./draft-stream.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./draft-stream.js")>();
  return {
    ...actual,
    createTelegramDraftStream: (params: Parameters<typeof actual.createTelegramDraftStream>[0]) => {
      const stream = actual.createTelegramDraftStream(params);
      observers.draftStream(stream);
      return stream;
    },
  };
});
vi.mock("./outbound-message-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./outbound-message-context.js")>();
  return {
    ...actual,
    recordOutboundMessageForPromptContext: async (
      params: Parameters<typeof actual.recordOutboundMessageForPromptContext>[0],
    ) => {
      await observers.recordOutbound(params);
      return await actual.recordOutboundMessageForPromptContext(params);
    },
  };
});

describe("Telegram quote selection and accepted reply targets through HTTP", () => {
  const http = createTelegramDispatchHttpFixture();
  const {
    calls,
    visibleMessages,
    acceptedCalls,
    createContext,
    emitToolStart,
    dispatchProgressTurn,
    waitForBotApiCall,
  } = http;
  const hasReaction = (call: (typeof calls)[number], emoji: string) =>
    call.method === "setMessageReaction" && JSON.stringify(call.fields.reaction).includes(emoji);
  beforeEach(() => {
    observers.draftStream.mockReset();
    observers.recordOutbound.mockReset().mockResolvedValue(undefined);
  });

  it.each(["off", "first", "all"] as const)(
    "keeps untagged private-topic finals on the inbound target with replies %s",
    async (replyToMode) => {
      for (const ancestor of ["forum-service", "ordinary"] as const) {
        const context = createContext();
        context.msg.reply_to_message = {
          chat: context.msg.chat,
          message_id: 9001,
          date: 1_700_000_000,
          from: { id: 42, is_bot: false, first_name: "Fixture" },
          reply_to_message: undefined,
          ...(ancestor === "forum-service"
            ? { forum_topic_created: { name: "Fixture topic", icon_color: 7322096 } }
            : { text: "An earlier message." }),
        };
        context.msg.message_thread_id = 77;
        context.threadSpec = { scope: "dm", id: 77 };
        context.replyThreadId = 77;
        Object.assign(context.ctxPayload, {
          To: "telegram:123:topic:77",
          OriginatingTo: "telegram:123:topic:77",
          MessageThreadId: 77,
          ReplyToId: "9001",
          ReplyChain: [{ messageId: "9001", sender: "Fixture" }],
        });
        const text = `Answer with ${ancestor} ancestry.`;
        await dispatchProgressTurn(async () => undefined, {
          mode: "off",
          toolProgress: false,
          context,
          replyToMode,
          finalReply: { text },
        });
        const sends = acceptedCalls.filter(
          (call) => call.method === "sendMessage" && call.fields.text === text,
        );
        expect(sends).toHaveLength(1);
        const fields = sends[0]!.fields;
        expect(fields.message_thread_id).toBe(77);
        if (replyToMode === "off") {
          expect(fields).not.toHaveProperty("reply_parameters");
          expect(fields).not.toHaveProperty("reply_to_message_id");
        } else {
          expect(telegramReplyId(fields)).toBe(context.msg.message_id);
        }
      }
    },
  );

  it.each([
    { replyToMode: "first", selection: "quote" },
    { replyToMode: "all", selection: "quote" },
    { replyToMode: "off", selection: "current" },
    { replyToMode: "off", selection: "explicit" },
  ] as const)(
    "preserves the $selection reply selection with replies $replyToMode",
    async ({ replyToMode, selection }) => {
      const context = createContext();
      Object.assign(context.ctxPayload, {
        ReplyToId: "9001",
        ReplyToBody: "Selected text.",
        ReplyToQuoteText: "Selected text.",
        ReplyToIsQuote: true,
      });
      const text = "Answer to the selected message.";
      const directive =
        selection === "current"
          ? "[[reply_to_current]] "
          : selection === "explicit"
            ? "[[reply_to:9002]] "
            : "";
      await dispatchProgressTurn(async () => undefined, {
        mode: "off",
        toolProgress: false,
        context,
        replyToMode,
        finalReply: {
          text: directive + text,
          ...(selection === "quote" ? { replyToId: String(context.msg.message_id) } : {}),
        },
      });
      const sends = acceptedCalls.filter(
        (call) => call.method === "sendMessage" && call.fields.text === text,
      );
      expect(sends).toHaveLength(1);
      const fields = sends[0]!.fields;
      const reply = fields.reply_parameters;
      expect(telegramReplyId(fields)).toBe(
        selection === "current" ? context.msg.message_id : selection === "explicit" ? 9002 : 9001,
      );
      if (selection === "quote") {
        expect(reply).toMatchObject({ quote: "Selected text." });
      }
    },
  );

  it.each([
    { replyToMode: "first", target: "inbound" },
    { replyToMode: "batched", target: "inbound" },
    { replyToMode: "first", target: "explicit" },
    { replyToMode: "batched", target: "explicit" },
  ] as const)(
    "preserves the $target final reply target after a $replyToMode progress card",
    async ({ replyToMode, target }) => {
      const context = createContext();
      const chat = {
        id: -1001,
        type: "supergroup",
        title: "Forum",
        is_forum: true,
      } satisfies Message["chat"];
      Object.assign(context, {
        chatId: chat.id,
        isGroup: true,
        isForum: true,
        replyThreadId: 15,
        threadSpec: { scope: "forum", id: 15 },
      });
      context.msg = { ...context.msg, chat, message_thread_id: 15, is_topic_message: true };
      context.route.sessionKey = "agent:default:telegram:group:-1001:topic:15";
      Object.assign(context.ctxPayload, {
        SessionKey: context.route.sessionKey,
        ChatType: "group",
        From: "telegram:-1001:topic:15",
        To: "telegram:-1001:topic:15",
        OriginatingChannel: "telegram",
        OriginatingTo: "telegram:-1001:topic:15",
      });
      const finalText = "The requested result is ready.";
      const finalTarget = target === "inbound" ? context.msg.message_id : 9001;
      const draftStreams: TelegramDraftStream[] = [];
      observers.draftStream.mockImplementation((stream) => {
        draftStreams.push(stream);
      });
      await dispatchProgressTurn(
        async (options) => {
          await options?.onItemEvent?.({
            kind: "preamble",
            itemId: "progress",
            phase: "end",
            progressText: "Checking the requested result.",
          });
          await waitForBotApiCall((call) => call.method === "sendMessage");
          await Promise.all(draftStreams.map((stream) => stream.waitForInFlight()));
          expect(draftStreams.some((stream) => stream.hasConsumedReplyTarget())).toBe(true);
          expect(acceptedCalls.find((call) => call.method === "sendMessage")?.fields).toMatchObject(
            {
              message_thread_id: 15,
              reply_parameters: { message_id: context.msg.message_id },
            },
          );
        },
        {
          mode: "progress",
          toolProgress: false,
          context,
          replyToMode,
          telegramCfg: {
            streaming: {
              mode: "progress",
              progress: { toolProgress: false, commentary: true },
            },
          },
          cfg: { messages: { groupChat: { visibleReplies: "automatic" } } },
          finalReply: {
            text: finalText,
            replyToId: String(finalTarget),
          },
        },
      );
      const finalAt = acceptedCalls.findIndex(
        (call) => call.method === "sendMessage" && call.fields.text === finalText,
      );
      expect(finalAt).toBeGreaterThanOrEqual(0);
      const fields = acceptedCalls[finalAt]!.fields;
      expect(fields.message_thread_id).toBe(15);
      expect(telegramReplyId(fields)).toBe(finalTarget);
      const retiredAt = acceptedCalls.findIndex((call) => call.method === "deleteMessage");
      expect(retiredAt).toBeGreaterThan(finalAt);
      expect([...visibleMessages.values()]).toEqual([finalText]);
    },
  );

  it("replies to a game without quoting the generated label", async () => {
    const context = createContext();
    Object.assign(context.msg, {
      text: undefined,
      game: { title: "Pairs", description: "Match cards", photo: [] },
    });
    await dispatchProgressTurn(async () => {}, {
      mode: "partial",
      toolProgress: false,
      context,
      replyToMode: "first",
      finalReply: { text: "The score." },
    });
    const reply = acceptedCalls.find((call) => call.method === "sendMessage")?.fields
      .reply_parameters;
    expect(reply).toMatchObject({ message_id: context.msg.message_id });
    expect(reply).not.toHaveProperty("quote");
  });

  it.each(["bot-reply", "older-source"] as const)(
    "selects the native reply target from %s context",
    async (selection) => {
      const context = createContext();
      const inboundId = context.msg.message_id;
      Object.assign(context.ctxPayload, {
        ReplyToId: "9001",
        ReplyToBody: "trimmed display body",
        ReplyToQuoteText: " quoted slice\n",
        ReplyToQuotePosition: 12,
        ReplyToQuoteEntities: [{ type: "italic", offset: 1, length: 6 }],
        ReplyToIsQuote: selection !== "older-source",
        ReplyToIsExternal: false,
        ReplyToQuoteSourceText: "  exact older source",
        ReplyToQuoteSourceEntities: [{ type: "bold", offset: 2, length: 5 }],
      });
      if (selection === "bot-reply") {
        context.msg.reply_to_message = {
          ...context.msg,
          message_id: 9001,
          from: { id: 99, is_bot: true, first_name: "Fixture bot" },
          reply_to_message: undefined,
        };
      }
      const preview = "A sufficiently long answer preview for the selected conversation.";
      await dispatchProgressTurn(
        async (options) => {
          await options?.onPartialReply?.({ text: preview });
          if (selection === "older-source") {
            await waitForBotApiCall((call) => call.method === "sendMessage");
            expect([...visibleMessages.values()]).toEqual([preview]);
            expect(
              acceptedCalls.find((call) => call.method === "sendMessage")?.fields.reply_parameters,
            ).toMatchObject({ message_id: inboundId });
          }
        },
        {
          mode: "partial",
          toolProgress: false,
          context,
          replyToMode: "first",
          finalReply: {
            text: "The selected answer.",
            replyToId: String(selection === "older-source" ? 9001 : inboundId),
          },
        },
      );
      const sends = acceptedCalls.filter((call) => call.method === "sendMessage");
      const final = sends.at(-1)?.fields;
      if (selection === "older-source") {
        expect(final?.reply_parameters).toMatchObject({
          message_id: 9001,
          quote: "  exact older source",
          quote_position: 0,
          quote_entities: [{ type: "bold", offset: 2, length: 5 }],
        });
        expect(sends.filter((call) => call.fields.text === "The selected answer.")).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(4_000);
        await waitForBotApiCall(
          (call) => call.method === "deleteMessage" && Number(call.fields.message_id) === 1,
        );
        expect(
          calls.some((call) => call.method === "editMessageText" && call.fields.message_id === 1),
        ).toBe(false);
        expect([...visibleMessages]).toEqual([[2, "The selected answer."]]);
      } else {
        expect(final?.reply_parameters).toMatchObject({ message_id: inboundId });
        expect(JSON.stringify(final)).not.toContain("quoted slice");
        expect(JSON.stringify(final)).not.toContain("9001");
      }
      expect([...visibleMessages.values()]).toEqual(["The selected answer."]);
    },
  );

  it("consumes an accepted batched target across retained-page fallback", async () => {
    const context = createContext();
    let rejected = false;
    http.respondToCall = (call) => {
      const reject = call.method === "sendMessage" && call.fields.text === "B".repeat(40);
      if (reject && !rejected) {
        rejected = true;
        return { error_code: 400, description: "Bad Request: final page rejected" };
      }
      return undefined;
    };
    const finalText = "A".repeat(80) + "B".repeat(40);
    await dispatchProgressTurn(
      async (options) => {
        await options?.onPartialReply?.({ text: "A".repeat(40) });
        await waitForBotApiCall((call) => call.method === "sendMessage");
      },
      {
        mode: "partial",
        toolProgress: false,
        context,
        replyToMode: "batched",
        textLimit: 80,
        finalReply: {
          text: finalText,
          replyToId: String(context.msg.message_id),
        },
      },
    );
    const sends = acceptedCalls.filter(
      (call) => call.method === "sendMessage" || call.method === "sendDocument",
    );
    expect(sends[0]?.fields.reply_parameters).toMatchObject({
      message_id: context.msg.message_id,
    });
    expect(sends).toHaveLength(2);
    expect(sends[1]?.fields).not.toHaveProperty("reply_parameters");
    expect(sends[1]?.fields).not.toHaveProperty("reply_to_message_id");
    expect([...visibleMessages.values()]).toEqual(["A".repeat(80), "B".repeat(40)]);
  });

  it("finalizes a current-message quote in place after quote rejection", async () => {
    const intro =
      "The complete explanation retains the original delivery context and all literal examples.";
    const fenced = "  [[reply_to_current]]\n  MEDIA:./fenced-example.txt";
    const preview = `${intro}\n\n\`\`\`text\n${fenced}`;
    const text = `${preview}\n\`\`\`\n\n    [[reply_to_current]]\n    MEDIA:./indented-example.txt\n\nDone.`;
    http.rejectNextQuote = true;
    await dispatchProgressTurn(
      async (options) => {
        await options?.onPartialReply?.({ text: preview, delta: preview });
        await waitForBotApiCall((call) => call.method === "sendMessage");
        await options?.onPartialReply?.({ text, replace: true });
      },
      {
        mode: "partial",
        toolProgress: false,
        replyToMode: "all",
        accountId: "sut",
        finalReply: { text, replyToCurrent: true },
      },
    );
    expect(visibleMessages.size).toBe(1);
    expect([...visibleMessages.values()]).toEqual([
      `${intro}\n\n<pre><code class="language-text">${fenced}\n</code></pre>\n<pre><code>[[reply_to_current]]\nMEDIA:./indented-example.txt\n</code></pre>\nDone.`,
    ]);
    const sends = calls.filter((call) => call.method === "sendMessage");
    expect(sends).toHaveLength(2);
    expect(sends[0]?.fields.reply_parameters).toMatchObject({
      quote: "Run the failing command.",
      quote_position: 0,
    });
    expect(sends[1]?.fields).toMatchObject({
      reply_to_message_id: expect.any(Number),
      allow_sending_without_reply: true,
    });
    expect(sends[0]?.fields.reply_parameters).toMatchObject({
      message_id: sends[1]?.fields.reply_to_message_id,
    });
    expect(sends[1]?.fields).not.toHaveProperty("reply_parameters");
    const edits = calls.filter((call) => call.method === "editMessageText");
    expect(edits.length).toBeGreaterThan(0);
    expect(edits.every((call) => call.fields.message_id === 1)).toBe(true);
    expect(calls.some((call) => call.method === "deleteMessage")).toBe(false);
  });

  it.each(["partial", "block"] as const)(
    "keeps the inbound reply target across %s previews in first mode",
    async (mode) => {
      const draftStreams: TelegramDraftStream[] = [];
      observers.draftStream.mockImplementation((stream) => {
        draftStreams.push(stream);
      });
      const context = createContext();
      const quote = {
        message_id: context.msg.message_id,
        quote: "Run the failing command.",
        quote_position: 0,
      };
      const preview = "The requested result is ready, and I am completing the final explanation.";
      const finalText = `${preview} Done.`;
      await dispatchProgressTurn(
        async (options) => {
          await emitToolStart(options, { name: "exec", phase: "start", toolCallId: "first" });
          await Promise.all(draftStreams.map((stream) => stream.flush()));
          const first = calls.find((call) => call.method === "sendMessage");
          expect(first?.fields.text).toContain("Exec");
          expect(first?.fields.reply_parameters).toMatchObject(quote);
          await options?.onAssistantMessageStart?.();
          await options?.onPartialReply?.({ text: preview, delta: preview });
          await Promise.all(draftStreams.map((stream) => stream.flush()));
          if (mode === "partial") {
            expect([...visibleMessages]).toEqual([[1, preview]]);
            expect(
              draftStreams.find((stream) => stream.messageId() === 1)?.hasConsumedReplyTarget(),
            ).toBe(true);
            return;
          }
          const sends = calls.filter((call) => call.method === "sendMessage");
          expect(sends).toHaveLength(2);
          expect(sends[1]?.fields.text).toBe(preview);
          expect(sends[1]?.fields).not.toHaveProperty("reply_parameters");
          expect(sends[1]?.fields).not.toHaveProperty("reply_to_message_id");
          await vi.advanceTimersByTimeAsync(4_000);
          await expect
            .poll(
              () =>
                draftStreams.find((stream) => stream.messageId() === 2)?.hasConsumedReplyTarget(),
              { timeout: 5_000 },
            )
            .toBe(false);
          expect(
            calls.some((call) => call.method === "deleteMessage" && call.fields.message_id === 1),
          ).toBe(true);
        },
        {
          mode,
          toolProgress: true,
          replyToMode: "first",
          accountId: "sut",
          context,
          finalReply: { text: finalText, replyToCurrent: true },
        },
      );
      await expect
        .poll(() => [...visibleMessages.values()], { timeout: 5_000 })
        .toEqual([finalText]);
      if (mode === "partial") {
        expect(calls.filter((call) => call.method === "sendMessage")).toHaveLength(1);
        expect(calls.some((call) => call.method === "deleteMessage")).toBe(false);
        expect([...visibleMessages.keys()]).toEqual([1]);
        return;
      }
      const finalSend = calls.find(
        (call) => call.method === "sendMessage" && call.fields.text === finalText,
      );
      expect(
        finalSend?.fields.reply_parameters,
        JSON.stringify({ calls, visibleMessages: [...visibleMessages] }),
      ).toMatchObject(quote);
      expect([...visibleMessages.keys()]).toEqual([3]);
    },
  );
  it("retains provider time and General-topic provenance in accepted transcript projections", async () => {
    await withOpenClawTestState({ prefix: "telegram-general-projection-" }, async (state) => {
      const context = createContext();
      const sessionKey = "agent:default:telegram:group:-1001:topic:1";
      const storePath = path.join(state.stateDir, "sessions.json");
      const scope = { agentId: "default", sessionKey, sessionId: "general-projection", storePath };
      const entry = { sessionId: scope.sessionId, updatedAt: Date.now() };
      await patchSessionEntry({ ...scope, fallbackEntry: entry, update: () => entry });
      const chat = {
        id: -1001,
        type: "supergroup",
        title: "Forum",
        is_forum: true,
      } satisfies Message["chat"];
      Object.assign(context, {
        chatId: -1001,
        isGroup: true,
        isForum: true,
        replyThreadId: 1,
        threadSpec: { scope: "forum", id: 1 },
      });
      context.msg = { ...context.msg, chat, message_thread_id: 1, is_topic_message: true };
      Object.assign(context.primaryCtx, {
        me: { id: 123456, is_bot: true, first_name: "Fixture Bot", username: "fixture_bot" },
      });
      context.route.sessionKey = sessionKey;
      Object.assign(context.ctxPayload, {
        SessionKey: sessionKey,
        ChatType: "group",
        From: "telegram:-1001:topic:1",
        To: "telegram:-1001:topic:1",
        OriginatingChannel: "telegram",
        OriginatingTo: "telegram:-1001:topic:1",
      });
      let sourceId: string | undefined;
      await dispatchProgressTurn(
        async () => {
          expect(
            sessionDeliveryOrigin(
              getSessionEntry({ storePath, sessionKey, readConsistency: "latest" }),
            ),
          ).toMatchObject({
            provider: "telegram",
            to: "telegram:-1001:topic:1",
          });
          sourceId = SessionManager.open(scope, state.stateDir).appendMessage(
            makeAgentAssistantMessage({
              content: [{ type: "text", text: "The General-topic answer." }],
              timestamp: Date.now(),
            }),
          );
        },
        {
          mode: "off",
          toolProgress: false,
          context,
          finalReply: { text: "The General-topic answer." },
          cfg: {
            session: { store: storePath },
            messages: { groupChat: { visibleReplies: "automatic" } },
          },
          telegramCfg: { name: "Configured Agent" },
        },
      );
      expect(acceptedCalls.filter(({ method }) => method === "sendMessage")).toEqual([
        {
          method: "sendMessage",
          fields: expect.objectContaining({ chat_id: "-1001", text: "The General-topic answer." }),
        },
      ]);
      const cache = createTelegramMessageCache({
        scope: resolveTelegramMessageCacheScope(storePath),
      });
      await expect(
        cache.get({ accountId: "default", chatId: -1001, messageId: "1" }),
      ).resolves.toMatchObject({
        body: "The General-topic answer.",
        sender: "Configured Agent (you)",
        senderId: "123456",
        timestamp: 1_700_000_000_000,
        threadBinding: { kind: "provider-observed-v1", threadSpec: { scope: "forum", id: 1 } },
        promptContextProjectionMarker: {
          kind: "valid",
          projection: { transcriptMessageId: sourceId, partIndex: 0, finalPart: true },
        },
      });
      await expect(
        cache.readHistoryWindow({ accountId: "default", chatId: -1001, threadId: 2, limit: 10 }),
      ).resolves.toEqual([]);
      await expect(wasSentByBot("-1001", 1, { session: { store: storePath } })).resolves.toBe(true);
    });
  });

  it.each([
    { scope: "forum", chatId: -1001, reply: "block" },
    { scope: "dm", chatId: 123, reply: "block" },
    { scope: "forum", chatId: -1001, reply: "native-quote final" },
    { scope: "dm", chatId: 123, reply: "native-quote final" },
    {
      scope: "dm",
      chatId: 123,
      reply: "block",
      text: "Read [docs](https://example.com/guide)",
      body: "Read docs (https://example.com/guide)",
    },
  ] as const)("caches a $scope topic $reply with Telegram's topic", async (row) => {
    const { scope, chatId, reply } = row;
    await withOpenClawTestState({ prefix: `telegram-${scope}-topic-reply-` }, async (state) => {
      const storePath = path.join(state.stateDir, "sessions.json");
      const context = createContext();
      Object.assign(context, {
        chatId,
        isGroup: scope === "forum",
        isForum: scope === "forum",
        replyThreadId: 77,
        threadSpec: { scope, id: 77 },
      });
      const chat =
        scope === "forum"
          ? ({ id: chatId, type: "supergroup", title: "Forum", is_forum: true } as const)
          : ({ id: chatId, type: "private", first_name: "Fixture" } as const);
      context.msg = { ...context.msg, chat, message_thread_id: 77, is_topic_message: true };
      const target = `telegram:${chatId}:topic:77`;
      Object.assign(context.ctxPayload, {
        ChatType: scope === "forum" ? "group" : "direct",
        To: target,
        OriginatingTo: target,
        MessageThreadId: 77,
        ...(reply === "block"
          ? {}
          : {
              ReplyToId: "9001",
              ReplyToBody: "Selected text.",
              ReplyToQuoteText: "Selected text.",
              ReplyToIsQuote: true,
            }),
      });
      const text =
        "text" in row ? row.text : reply === "block" ? "The topic block." : "The quoted final.";
      await dispatchProgressTurn(
        async (options) => {
          if (reply === "block") {
            await options?.onBlockReply?.({ text });
          }
        },
        {
          mode: "off",
          toolProgress: false,
          context,
          ...(reply === "block" ? {} : { replyToMode: "first" as const }),
          finalReply:
            reply === "block"
              ? { text: "Done." }
              : { text, replyToId: String(context.msg.message_id) },
          cfg: {
            session: { store: storePath },
            messages: { groupChat: { visibleReplies: "automatic" } },
          },
        },
      );
      const [messageId] = [...visibleMessages].find(([, sent]) => sent !== "Done.") ?? [];
      const cache = createTelegramMessageCache({
        scope: resolveTelegramMessageCacheScope(storePath),
      });
      const node = await cache.get({
        accountId: "default",
        chatId,
        messageId: String(messageId),
      });
      expect(node?.body).toBe("body" in row ? row.body : text);
      expect(resolveProviderObservedTelegramThreadSpec(node)).toEqual({ scope, id: 77 });
    });
  });

  it("keeps accepted quoted delivery visible when history finalization fails", async () => {
    await withOpenClawTestState({ prefix: "telegram-history-failure-" }, async (state) => {
      const context = createContext();
      const scope = {
        agentId: "default",
        sessionKey: context.route.sessionKey,
        sessionId: "history-failure",
        storePath: path.join(state.stateDir, "sessions.json"),
      };
      const entry = { sessionId: scope.sessionId, updatedAt: Date.now() };
      await patchSessionEntry({ ...scope, fallbackEntry: entry, update: () => entry });
      Object.assign(context.ctxPayload, {
        ReplyToId: "9001",
        ReplyToBody: "quoted slice",
        ReplyToQuoteText: "quoted slice",
        ReplyToIsQuote: true,
      });
      let failed = false;
      observers.recordOutbound.mockImplementation(async (params) => {
        if (params.promptContextProjection?.finalPart) {
          failed = true;
          throw new Error("history finalization unavailable");
        }
      });
      await dispatchProgressTurn(
        async () => {
          SessionManager.open(scope, state.stateDir).appendMessage(
            makeAgentAssistantMessage({
              content: [{ type: "text", text: "Accepted quoted answer" }],
              timestamp: Date.now(),
            }),
          );
        },
        {
          mode: "off",
          toolProgress: false,
          context,
          replyToMode: "all",
          cfg: { session: { store: scope.storePath } },
          finalReply: { text: "Accepted quoted answer", replyToId: "9001" },
          allowErrors: true,
        },
      );
      expect(failed).toBe(true);
      expect(acceptedCalls.filter(({ method }) => method === "sendMessage")).toEqual([
        {
          method: "sendMessage",
          fields: expect.objectContaining({
            text: "Accepted quoted answer",
            reply_parameters: expect.objectContaining({ message_id: 9001, quote: "quoted slice" }),
          }),
        },
      ]);
      expect([...visibleMessages.values()]).toEqual(["Accepted quoted answer"]);
    });
  });

  it.each(["success", "superseded"] as const)(
    "restores real status reactions after %s without late stall work",
    async (outcome) => {
      const context = createContext();
      const cancelled = outcome === "superseded";
      const queued = createDeferred<void>();
      const reactionErrors: unknown[] = [];
      const controller = createStatusReactionController({
        enabled: true,
        initialEmoji: "👀",
        emojis: { done: "👍", error: "😱" },
        timing: { debounceMs: 0, doneHoldMs: 0, errorHoldMs: 0 },
        adapter: {
          setReaction: async (emoji) => {
            await reactMessageTelegram("123", context.msg.message_id, emoji, {
              api: http.bot.api,
              token: http.token,
              cfg: { channels: { telegram: { botToken: http.token, apiRoot: http.apiRoot } } },
            });
            if (emoji === "👀") {
              queued.resolve();
            }
          },
        },
        onError: (error) => {
          reactionErrors.push(error);
          queued.reject(error);
        },
      });
      context.statusReactionController = controller;
      await controller.setQueued();
      await queued.promise;
      const abort = new AbortController();
      const held = {
        predicate: (call: { method: string }) => call.method === "setMessageReaction",
        arrived: createDeferred<void>(),
        release: createDeferred<void>(),
      };
      if (outcome === "success") {
        http.holdNextCall = held;
      }
      try {
        const work = dispatchProgressTurn(
          async (options) => {
            if (outcome === "success") {
              const tool = emitToolStart(options, {
                name: "exec",
                toolCallId: "held-status",
                phase: "start",
              });
              try {
                await held.arrived.promise;
                await waitForBotApiCall(
                  (call) =>
                    call.method === "sendMessage" && String(call.fields.text).includes("Exec"),
                );
                expect([...visibleMessages.values()]).toEqual([expect.stringContaining("Exec")]);
              } finally {
                held.release.resolve();
              }
              await tool;
              await waitForBotApiCall((call) => hasReaction(call, "🛠️"));
              await options?.onCompactionStart?.();
              await waitForBotApiCall((call) => hasReaction(call, "\u{1f5dc}\ufe0f"));
              const callsBeforeCompactionEnd = calls.length;
              const acceptedBeforeCompactionEnd = acceptedCalls.length;
              await options?.onCompactionEnd?.({ completed: true });
              await waitForBotApiCall(
                (call) =>
                  calls.indexOf(call) >= callsBeforeCompactionEnd && hasReaction(call, "🧠"),
              );
              expect(acceptedCalls.slice(acceptedBeforeCompactionEnd)).toContainEqual({
                method: "setMessageReaction",
                fields: expect.objectContaining({ reaction: [{ type: "emoji", emoji: "🧠" }] }),
              });
            } else {
              throw new Error("model failed");
            }
          },
          {
            mode: "progress",
            toolProgress: true,
            context,
            finalReply: { text: "Completed." },
            turnAdoptionLifecycle: cancelled
              ? {
                  abortSignal: abort.signal,
                  onAdopted: () => {
                    throw new Error("Cancelled turn was adopted");
                  },
                }
              : undefined,
          },
        );
        if (outcome === "superseded") {
          abort.abort(new Error("authority expired during preparation"));
        }
        await work;
        await vi.advanceTimersByTimeAsync(31_000);
        if (!cancelled) {
          const initialReaction = calls.find(({ method }) => method === "setMessageReaction");
          await waitForBotApiCall((call) => call !== initialReaction && hasReaction(call, "👀"));
        }
        expect(reactionErrors).toEqual([]);
        const reactions = acceptedCalls
          .filter(({ method }) => method === "setMessageReaction")
          .map(({ fields }) => fields.reaction);
        if (cancelled) {
          expect(reactions).toEqual([[{ type: "emoji", emoji: "👀" }]]);
          expect(calls.filter(({ method }) => method !== "setMessageReaction")).toEqual([]);
        } else {
          expect(reactions.at(-1)).toEqual([{ type: "emoji", emoji: "👀" }]);
          expect([...visibleMessages.values()]).toEqual(["Completed."]);
          expect(reactions).toContainEqual([{ type: "emoji", emoji: "👍" }]);
          if (outcome === "success") {
            expect(reactions).toContainEqual([{ type: "emoji", emoji: "\u{1f5dc}\ufe0f" }]);
          }
        }
      } finally {
        held.release.resolve();
        await controller.clear();
      }
    },
  );

  it("keeps participant media roots and mirrored sessions isolated through real group delivery", async () => {
    const state = http.state;
    const store = state.path("{agentId}", "sessions.json");
    const cfg = {
      agents: {
        ownership: "explicit" as const,
        entries: {
          root: { workspace: state.path("root") },
          alice: { workspace: state.path("alice"), identity: { name: "Alice [reviewer]" } },
          bob: { workspace: state.path("bob"), identity: { name: "Bob" } },
        },
      },
      bindings: [{ agentId: "root", match: { channel: "telegram", accountId: "default" } }],
      session: { store, dmScope: "per-channel-peer" as const },
      broadcast: { "telegram:123": ["alice", "bob"] },
    };
    for (const agentId of ["alice", "bob"]) {
      await fs.mkdir(state.path(agentId), { recursive: true });
      await fs.writeFile(state.path(agentId, `${agentId}.txt`), `${agentId} owned bytes`);
      const entry = { sessionId: `session-${agentId}`, updatedAt: Date.now() };
      await patchSessionEntry({
        agentId,
        sessionKey: `agent:${agentId}:telegram:direct:123`,
        storePath: state.path(agentId, "sessions.json"),
        fallbackEntry: entry,
        update: () => entry,
      });
    }
    const context = createContext();
    context.route = {
      ...context.route,
      agentId: "root",
      sessionKey: "agent:root:telegram:direct:123",
      dmScope: "per-channel-peer",
    };
    context.ctxPayload = finalizeInboundContext({
      ...context.ctxPayload,
      AgentId: "root",
      SessionKey: context.route.sessionKey,
      DmScope: "per-channel-peer",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:123",
      NativeChannelId: "123",
      AccountId: "default",
      From: "telegram:123",
      To: "telegram:123",
      ReplyToId: String(context.msg.message_id),
      ReplyToQuoteText: "Review the attachment",
      ReplyToIsQuote: true,
      GroupThread: resolveGroupThreadMentionFacts({
        cfg,
        channel: "telegram",
        peerId: "123",
        text: "Review the attachment",
        sessionKey: context.route.sessionKey,
      }),
    });
    await dispatchProgressTurn(async () => undefined, {
      mode: "off",
      toolProgress: false,
      context,
      cfg,
      replyToMode: "all",
      producer: async ({ ctx, dispatcher }) => {
        const agentId = ctx.AgentId;
        if (agentId !== "alice" && agentId !== "bob") {
          throw new Error(`Unexpected participant ${agentId}`);
        }
        const queuedFinal = dispatcher.sendFinalReply({
          text: `Attachment from ${agentId}`,
          mediaUrl: state.path(agentId, `${agentId}.txt`),
        });
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    });
    const documents = acceptedCalls.filter(({ method }) => method === "sendDocument");
    expect(documents).toHaveLength(2);
    const uploaded = await Promise.all(
      documents.map(async ({ fields }) => {
        const file = resolveTelegramTestUpload(fields, "document");
        return [file.name, await file.text()];
      }),
    );
    expect(uploaded.toSorted(([left], [right]) => left!.localeCompare(right!))).toEqual([
      ["alice.txt", "alice owned bytes"],
      ["bob.txt", "bob owned bytes"],
    ]);
    for (const agentId of ["alice", "bob"]) {
      const entries = await readVisibleSessionTranscriptMessageEntries({
        agentId,
        sessionKey: `agent:${agentId}:telegram:direct:123`,
        sessionId: `session-${agentId}`,
        storePath: state.path(agentId, "sessions.json"),
      });
      expect(JSON.stringify(entries)).toContain(`${agentId}.txt`);
      expect(JSON.stringify(entries)).not.toContain(`${agentId === "alice" ? "bob" : "alice"}.txt`);
    }
  });
  it("suppresses late nonterminal diagnostics without hiding a terminal failure", async () => {
    await dispatchProgressTurn(async () => undefined, {
      mode: "off",
      toolProgress: false,
      producer: async ({ dispatcher }) => {
        dispatcher.sendToolResult({ text: "Diagnostic before final", isError: true });
        dispatcher.sendFinalReply({ text: "Accepted answer" });
        dispatcher.sendToolResult({ text: "Hidden late tool" });
        dispatcher.sendFinalReply(
          setReplyPayloadMetadata(
            { text: "Hidden late warning", isError: true },
            { nonTerminalToolErrorWarning: true },
          ),
        );
        const queuedFinal = dispatcher.sendFinalReply({ text: "Terminal failure", isError: true });
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect([...visibleMessages.values()]).toEqual([
      "Diagnostic before final",
      "Accepted answer",
      "Terminal failure",
    ]);
  });

  it.each(["first", "batched"] as const)(
    "supplies one %s tool reply slot per turn and resets it for queued followups",
    async (replyToMode) => {
      let previousRef: { value: boolean } | undefined;
      for (let turnIndex = 0; turnIndex < 2; turnIndex++) {
        const context = createContext();
        await dispatchProgressTurn(
          async (options, channelOptions) => {
            const ref = expectDefined(options?.hasRepliedRef, "dispatch tool reply state");
            expect(ref).toEqual({ value: false });
            expect(ref).toBe(channelOptions?.hasRepliedRef);
            expect(ref).not.toBe(previousRef);

            ref.value = true;
            expect(channelOptions?.hasRepliedRef?.value).toBe(true);

            await expectDefined(
              channelOptions?.onQueuedFollowupAdmitted,
              "queued followup admission callback",
            )();
            expect(options?.hasRepliedRef).toBe(ref);
            expect(ref.value).toBe(false);
            ref.value = true;
            previousRef = ref;
          },
          {
            context,
            mode: "off",
            toolProgress: false,
            replyToMode,
            finalReply: { text: `Final answer ${turnIndex}.` },
          },
        );
      }
      expect([...visibleMessages.values()]).toEqual(["Final answer 0.", "Final answer 1."]);
    },
  );

  it("aligns preview and final reply target for coalesced multi-message batches with a valid last-message quote", async () => {
    const context = createContext();
    context.msg = {
      ...context.msg,
      message_id: 4,
      text: "First batched line\n\nSecond batched line",
    };
    context.replyTargetMsg = {
      ...context.msg,
      message_id: 7,
      text: "Second batched line",
    };
    context.ctxPayload.MessageSid = "7";
    context.ctxPayload.MessageSidFirst = "4";
    context.ctxPayload.MessageSidLast = "7";
    const preview = "Update landed — you're on 2026.12.27, and checking gateway status now.";
    const finalText = `${preview} All checks passed.`;
    await dispatchProgressTurn(
      async (options) => {
        await options?.onPartialReply?.({ text: preview, delta: preview });
        await expect
          .poll(() => [...visibleMessages.values()], { timeout: 5_000 })
          .toEqual([preview]);
      },
      {
        context,
        mode: "partial",
        toolProgress: false,
        replyToMode: "first",
        finalReply: { text: finalText, replyToCurrent: true },
      },
    );
    expect([...visibleMessages.values()]).toEqual([finalText]);
    const sends = calls.filter((call) => call.method === "sendMessage");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.fields.reply_parameters).toEqual({
      message_id: 7,
      quote: "Second batched line",
      quote_position: 0,
      allow_sending_without_reply: true,
    });
    expect(calls.some((call) => call.method === "deleteMessage")).toBe(false);
    expect([...visibleMessages.keys()]).toEqual([1]);
  });

  it("preserves a valid native quote from the last message in a photo-plus-text batch with streaming off", async () => {
    const context = createContext();
    context.msg = {
      ...context.msg,
      message_id: 10,
      text: "Forwarded note excerpt",
    };
    context.replyTargetMsg = {
      ...context.msg,
      message_id: 11,
      text: "Forwarded note excerpt",
    };
    context.ctxPayload.MessageSid = "11";
    context.ctxPayload.MessageSidFirst = "10";
    context.ctxPayload.MessageSidLast = "11";
    await dispatchProgressTurn(async () => undefined, {
      context,
      mode: "off",
      toolProgress: false,
      replyToMode: "first",
      finalReply: { text: "Reviewed the forwarded photo and note.", replyToCurrent: true },
    });
    const sends = calls.filter((call) => call.method === "sendMessage");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.fields.reply_parameters).toEqual({
      message_id: 11,
      quote: "Forwarded note excerpt",
      quote_position: 0,
      allow_sending_without_reply: true,
    });
  });

  it("keeps msg.message_id as draft reply target when MessageSid is a synthetic numeric override", async () => {
    const context = createContext();
    context.msg = {
      ...context.msg,
      message_id: 42,
      text: "Poll vote summary",
    };
    context.ctxPayload.MessageSid = "9007199254740001";
    const preview = "Recording the poll response right now in this topic.";
    const finalText = `${preview} Done.`;
    await dispatchProgressTurn(
      async (options) => {
        await options?.onPartialReply?.({ text: preview, delta: preview });
        await expect
          .poll(() => [...visibleMessages.values()], { timeout: 5_000 })
          .toEqual([preview]);
      },
      {
        context,
        mode: "partial",
        toolProgress: false,
        replyToMode: "first",
        finalReply: { text: finalText },
      },
    );
    const sends = calls.filter((call) => call.method === "sendMessage");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.fields.reply_parameters).toMatchObject({
      message_id: 42,
    });
  });
});
