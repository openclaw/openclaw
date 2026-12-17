import { createHash } from "node:crypto";
import { GrammyError } from "grammy";
import { AsyncWorkScope, getAsyncWorkSignal } from "openclaw/plugin-sdk/concurrency-runtime";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mergeTelegramAccountConfig } from "./account-config.js";
import {
  appendAssistantMirrorMessageByIdentity,
  createBot,
  createContext,
  deliverReplies,
  describeTelegramDispatch,
  dispatchWithContext,
  dispatchReplyWithBufferedBlockDispatcher,
  generateTopicLabel,
  mockDefaultSessionEntry,
} from "./bot-message-dispatch.test-harness.js";
import { resolveTelegramForumTopicMetadata } from "./forum-topic-metadata.js";
import { resetTelegramTopicNameCacheForTest } from "./runtime.test-support.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import {
  getTopicMetadata,
  resolveTelegramAccountTopicCacheScope,
  resolveTelegramTopicNameCacheScope,
  updateTopicMetadata,
} from "./topic-name-cache.js";

const topicContext = (RawBody: string, ThreadLabel: string, accountId = "default", extra = {}) =>
  createContext({
    accountId,
    topicName: ThreadLabel,
    topicNameSource: ThreadLabel === "New Thread" ? "automatic" : "explicit",
    ctxPayload: {
      ...createContext().ctxPayload,
      RawBody,
      ThreadLabel,
      ThreadLabelSource: ThreadLabel === "New Thread" ? "automatic" : "explicit",
      ...extra,
    },
  });
const replyWith = (text: string) =>
  dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
    await dispatcherOptions.deliver({ text }, { kind: "final" });
    return { queuedFinal: true };
  });

async function dispatchAndSettle(
  params: Parameters<typeof dispatchWithContext>[0],
  turn?: AsyncWorkScope,
) {
  // The rename runs outside the reply turn. Finish that real write before
  // checking title ownership or replacing this test's store and session spies.
  using detached = vi.spyOn(
    await import("openclaw/plugin-sdk/concurrency-runtime"),
    "runInDetachedAsyncContext",
  );
  if (turn) {
    await turn.track(() => dispatchWithContext(params));
    await turn.drain();
  } else {
    await dispatchWithContext(params);
  }
  await Promise.all(detached.mock.results.map((task) => task.value));
}

let sessionRuntime: typeof import("openclaw/plugin-sdk/session-store-runtime");
beforeEach(async () => {
  // Dispatch loads the harness's session store. Observe that same module
  // after its mocks are installed so the assertion sees the confirmed write.
  sessionRuntime = await import("openclaw/plugin-sdk/session-store-runtime");
  vi.spyOn(sessionRuntime, "recordSessionMetaFromInbound").mockResolvedValue(null);
});
afterEach(() => vi.restoreAllMocks());

describeTelegramDispatch("Forum topic labels", () => {
  it.each([
    {
      intent: "automatic",
      configured: true,
      implicit: true,
      id: 12,
      enabled: true,
      expected: true,
    },
    {
      intent: "ambiguous prior forum title",
      configured: true,
      implicit: true,
      id: 12,
      enabled: true,
      expected: false,
    },
    {
      intent: "renamed during generation",
      configured: true,
      implicit: true,
      id: 12,
      enabled: true,
      expected: false,
    },
    {
      intent: "service event",
      configured: true,
      implicit: true,
      id: 12,
      enabled: true,
      expected: false,
    },
    {
      intent: "inherited DM default",
      configured: undefined,
      implicit: true,
      id: 12,
      enabled: true,
      expected: false,
    },
    { intent: "manual", configured: true, implicit: false, id: 12, enabled: true, expected: false },
    {
      intent: "unknown",
      configured: true,
      implicit: undefined,
      id: 12,
      enabled: true,
      expected: false,
    },
    { intent: "General", configured: true, implicit: true, id: 1, enabled: true, expected: false },
    {
      intent: "disabled edits",
      configured: true,
      implicit: true,
      id: 12,
      enabled: false,
      expected: false,
    },
    {
      intent: "inherited disabled edits",
      configured: true,
      implicit: true,
      id: 12,
      enabled: false,
      accountActions: { reactions: false },
      expected: false,
    },
    {
      intent: "account enables edits",
      configured: true,
      implicit: true,
      id: 12,
      enabled: false,
      accountActions: { editForumTopic: true },
      expected: true,
    },
    {
      intent: "account disables edits",
      configured: true,
      implicit: true,
      id: 12,
      enabled: true,
      accountActions: { editForumTopic: false },
      expected: false,
    },
  ])(
    "honors $intent naming on the first message",
    async (row) => {
      const { intent, configured, implicit, id, enabled, expected } = row;
      const accountActions = "accountActions" in row ? row.accountActions : undefined;
      const accountId = accountActions ? "work" : "default";
      const cfg = {
        channels: {
          telegram: {
            autoTopicLabel: true,
            actions: { editForumTopic: enabled },
            ...(accountActions ? { accounts: { work: { actions: accountActions } } } : {}),
          },
        },
      };
      replyWith("Done");
      const chatId = -10042;
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      const title = "Existing";
      const body = "Review the build";
      const chat = {
        id: chatId,
        type: "supergroup" as const,
        title: "Discussion",
        is_forum: true as const,
      };
      if (intent === "ambiguous prior forum title") {
        await updateTopicMetadata(chatId, id, { name: title, nameSource: "automatic" }, scope);
      } else if (implicit) {
        await resolveTelegramForumTopicMetadata({
          msg: {
            chat,
            date: 1,
            message_id: id,
            forum_topic_created: { name: title, is_name_implicit: true, icon_color: 7322096 },
          },
          threadId: id,
          scope,
        });
      } else if (implicit === false) {
        await updateTopicMetadata(chatId, id, { name: title }, scope);
      }
      resetTelegramTopicNameCacheForTest();
      const { nameSource: topicNameSource } = await resolveTelegramForumTopicMetadata({
        msg: { chat, date: 2, message_id: id + 1, text: body },
        threadId: id,
        scope,
      });
      const renamed = intent === "renamed during generation";
      generateTopicLabel.mockImplementation(async () => {
        if (renamed) {
          await updateTopicMetadata(chatId, id, { name: "Human title" }, scope);
        }
        return "Review";
      });
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      const context = createContext({
        accountId,
        route: { ...createContext().route, accountId },
        isGroup: true,
        chatId,
        topicName: title,
        topicNameSource,
        groupConfig: { autoTopicLabel: configured },
        threadSpec: { id, scope: "forum" },
        resolvedThreadId: id,
        replyThreadId: id,
        ctxPayload: {
          InboundEventKind: intent === "service event" ? "room_event" : "user_request",
          From: `telegram:group:${chatId}:topic:${id}`,
          To: `telegram:${chatId}`,
          SessionKey: `agent:default:telegram:group:${chatId}:topic:${id}`,
          ChatType: "group",
          TopicName: title,
          Body: body,
          BodyForAgent: body,
          BodyForCommands: body,
          CommandBody: body,
          CommandAuthorized: false,
          RawBody: body,
        },
      });
      const log = vi.spyOn(runtimeEnv, "logVerbose");
      await dispatchAndSettle({
        context,
        bot,
        streamMode: "off",
        cfg,
        telegramCfg: mergeTelegramAccountConfig(cfg, accountId),
      });
      if (!expected) {
        if (renamed) {
          expect(log).toHaveBeenCalledWith("auto-topic-label: topic name changed, skipping rename");
          expect((await getTopicMetadata(chatId, id, scope))?.name).toBe("Human title");
        }
        expect(generateTopicLabel).toHaveBeenCalledTimes(renamed ? 1 : 0);
        expect(edit).not.toHaveBeenCalled();
        return;
      }
      expect(sessionRuntime.recordSessionMetaFromInbound).toHaveBeenCalledExactlyOnceWith({
        storePath: context.turn.storePath,
        sessionKey: context.ctxPayload.SessionKey,
        createIfMissing: false,
        keepDeliveryRoute: true,
        ctx: {
          Provider: "telegram",
          AccountId: accountId,
          ChatType: "group",
          From: `telegram:group:${chatId}:topic:${id}`,
          MessageThreadId: id,
          TopicName: "Review",
        },
      });
      expect(context.turn.recordInboundSession).not.toHaveBeenCalledWith(
        expect.objectContaining({ ctx: expect.objectContaining({ TopicName: "Review" }) }),
      );
      expect((await getTopicMetadata(chatId, id, scope))?.name).toBe("Review");
      expect(edit).toHaveBeenCalledWith(chatId, id, { name: "Review" });
    },
  );
});

describeTelegramDispatch("DM topic label recovery", () => {
  const http = useTelegramHttpFixture();
  it("names from the first real message after a command, outside the closed turn scope", async () => {
    replyWith("Done");
    generateTopicLabel.mockImplementation(async () => {
      await new Promise(setImmediate);
      getAsyncWorkSignal()?.throwIfAborted();
      return "Invoice review";
    });
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const command = topicContext("/model", "New Thread", "default", { CommandSource: "text" });
    await dispatchAndSettle({ context: command, bot, streamMode: "off" });
    expect(generateTopicLabel).not.toHaveBeenCalled();
    const turn = new AsyncWorkScope();
    const real = topicContext("/tmp/report.csv summarize", "New Thread");
    await dispatchAndSettle({ context: real, bot, streamMode: "off" }, turn);
    expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" });
  });
  it.each([
    { label: "Pinned session", topicName: "New Thread" },
    { label: undefined, topicName: "Personal projects" },
  ])("preserves an existing title after reset for $topicName", async ({ label, topicName }) => {
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: false, label, topicName });
    replyWith("Done");
    await dispatchAndSettle({
      context: createContext({
        topicNameSource: label ? "automatic" : undefined,
        ctxPayload: { ...createContext().ctxPayload, RawBody: "Continue" },
      }),
      bot: createBot(),
      streamMode: "off",
    });
    expect(generateTopicLabel).not.toHaveBeenCalled();
  });

  it("preserves an explicit topic-edit after failed labeling without a service-message echo", async () => {
    const cfg = {
      ...http.cfg,
      channels: {
        telegram: {
          ...http.cfg.channels.telegram,
          accounts: { alerts: { botToken: "654321:topic-recovery-fixture" } },
          actions: { editForumTopic: true },
        },
      },
    };
    const scope = resolveTelegramAccountTopicCacheScope(createContext().turn.storePath, "alerts");
    await updateTopicMetadata(123, 777, { name: "New Thread", nameSource: "automatic" }, scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const context = () => topicContext("Review an invoice", "New Thread", "alerts");
    replyWith("Invoice details");
    generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
    await dispatchAndSettle({ context: context(), cfg, bot, streamMode: "off" });
    expect(generateTopicLabel).toHaveBeenCalledTimes(1);
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
    const skipLog = vi.spyOn(runtimeEnv, "logVerbose");
    dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
      async ({ dispatcherOptions }) => {
        const { handleTelegramAction } = await import("./action-runtime.js");
        await handleTelegramAction(
          {
            action: "topic-edit",
            chatId: "123",
            threadId: 777,
            name: "Manual invoice title",
            accountId: "alerts",
          },
          cfg,
        );
        await dispatcherOptions.deliver({ text: "Renamed the topic" }, { kind: "final" });
        return { queuedFinal: true };
      },
    );
    await dispatchAndSettle({ context: context(), cfg, bot, streamMode: "off" });
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(skipLog).toHaveBeenCalledWith("auto-topic-label: topic name changed, skipping rename");
    expect(http.requests).toEqual([
      {
        method: "editForumTopic",
        fields: { chat_id: "123", message_thread_id: 777, name: "Manual invoice title" },
      },
    ]);
    expect(await getTopicMetadata(123, 777, scope)).toMatchObject({ name: "Manual invoice title" });
    expect(edit).not.toHaveBeenCalled();
  });

  it.each([
    { source: "v2026.12.13", retry: true, quote: false },
    { source: "v2026.12.13", retry: true, quote: true },
    { source: "legacy manual title", retry: false, quote: false },
    { source: "legacy manual title", retry: false, quote: true },
    { source: "legacy placeholder", retry: true, quote: false },
    { source: "legacy placeholder", retry: true, quote: true },
    { source: "cache only", retry: true, quote: true },
    { source: "surviving session", retry: true, quote: false },
    { source: "surviving session", retry: true, quote: true },
    { source: "explicit", retry: false, quote: false },
    { source: "explicit", retry: false, quote: true },
    { source: "renamed session", retry: false, quote: true },
    { source: "quoted creation only", retry: false, quote: true },
  ])(
    "handles the $source after restart with a quoted creation of $quote",
    async ({ source, retry, quote }) => {
      const store = createContext().turn.storePath;
      const scope = resolveTelegramAccountTopicCacheScope(store, "default");
      const delayedCreation = source === "legacy manual title" || source === "legacy placeholder";
      const persisted = source === "v2026.12.13" || source === "cache only" || delayedCreation;
      const name = source === "legacy manual title" ? "Family" : "New Thread";
      if (persisted) {
        const hash = createHash("sha256")
          .update(store + "\u0000telegram-account:default")
          .digest("hex")
          .slice(0, 16);
        const legacy = createPluginStateKeyedStoreForTests("telegram", {
          namespace: `telegram.topic-name-cache.${hash}`,
          maxEntries: 2_048,
        });
        await legacy.register("123:777", { name, updatedAt: 123 });
      } else if (source === "explicit") {
        await updateTopicMetadata(123, 777, { name }, scope);
      }
      resetTelegramTopicNameCacheForTest();
      const chat = { id: 123, type: "private" as const, first_name: "User" };
      if (delayedCreation) {
        await resolveTelegramForumTopicMetadata({
          msg: {
            message_id: 777,
            date: 121,
            chat,
            message_thread_id: 777,
            is_topic_message: true,
            forum_topic_created: {
              name: "Draft title",
              icon_color: 7322096,
              ...(retry ? {} : { is_name_implicit: true as const }),
            },
          },
          scope,
          threadId: 777,
        });
        resetTelegramTopicNameCacheForTest();
      }
      const topic = await resolveTelegramForumTopicMetadata({
        msg: {
          message_id: 778,
          date: 123,
          chat,
          ...(quote
            ? {
                reply_to_message: {
                  reply_to_message: undefined,
                  message_id: 777,
                  date: 121,
                  chat,
                  forum_topic_created: {
                    name: "Draft title",
                    icon_color: 7322096,
                    is_name_implicit: true as const,
                  },
                },
              }
            : {}),
          message_thread_id: 777,
          is_topic_message: true,
          text: "Resume",
        },
        scope,
        threadId: 777,
      });
      expect(topic.topicName).toBe(source === "explicit" || persisted ? name : undefined);
      const noSessionTitle = source === "quoted creation only" || source === "cache only";
      mockDefaultSessionEntry({
        sessionId: "s1",
        systemSent: !noSessionTitle,
        topicName: noSessionTitle ? undefined : source === "renamed session" ? "Family" : name,
      });
      replyWith("Done");
      generateTopicLabel.mockResolvedValue("Invoice review");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      const context = createContext({
        topicName: topic.topicName,
        topicNameSource: topic.nameSource,
        ctxPayload: {
          ...createContext().ctxPayload,
          ThreadLabel: topic.topicName,
          ThreadLabelSource: topic.nameSource,
          RawBody: "Resume",
        },
      });
      await dispatchAndSettle({ context, bot, streamMode: "off" });
      if (retry) {
        expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" });
      } else {
        expect(generateTopicLabel).not.toHaveBeenCalled();
      }
      if (persisted) {
        expect(topic.nameSource).toBeUndefined();
      }
    },
  );

  it("preserves a local label set during automatic naming after a mirrored reply", async () => {
    mockDefaultSessionEntry();
    replyWith("Done");
    deliverReplies.mockImplementationOnce(async ({ transcriptMirror }) => {
      await transcriptMirror({ text: "Done" });
      return { delivered: true };
    });
    generateTopicLabel.mockImplementationOnce(async () => {
      mockDefaultSessionEntry({ sessionId: "s1", label: "My invoices" });
      return "Invoice review";
    });
    const logged = vi.spyOn(runtimeEnv, "logVerbose");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchAndSettle({
      context: topicContext("Review an invoice", "New Thread"),
      bot,
      streamMode: "off",
    });
    expect(appendAssistantMirrorMessageByIdentity).toHaveBeenCalledOnce();
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    expect(
      edit.mock.calls.length > 0 ||
        logged.mock.calls.some(
          ([message]) => message === "auto-topic-label: topic name changed, skipping rename",
        ),
    ).toBe(true);
    expect(edit).not.toHaveBeenCalled();
  });

  it("ignores a delayed automatic creation after a manual edit survives eviction", async () => {
    replyWith("Done");
    mockDefaultSessionEntry({
      sessionId: "s1",
      systemSent: true,
      topicName: "Invoices",
      topicNameSource: "explicit",
    });
    await dispatchAndSettle({
      context: topicContext("Check the new invoice", "New Thread"),
      bot: createBot(),
      streamMode: "off",
    });
    expect(generateTopicLabel).not.toHaveBeenCalled();
  });

  it.each(["reset", "cache failure"] as const)(
    "records only the topic name after a confirmed rename across a %s",
    async (event) => {
      const entry = { topicName: "New Thread", topicNameSource: "automatic" };
      mockDefaultSessionEntry({ ...entry, sessionId: "first" });
      const context = topicContext("Review an invoice", "New Thread");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic").mockImplementationOnce(async () => {
        if (event === "reset") {
          mockDefaultSessionEntry({ ...entry, sessionId: "next" });
        }
        return true as const;
      });
      const persist = vi.spyOn(await import("./topic-name-cache.js"), "updateTopicMetadata");
      if (event === "cache failure") {
        persist.mockRejectedValueOnce(new Error("cache busy"));
      }
      generateTopicLabel.mockResolvedValue("Invoice review");
      replyWith("Done");
      await dispatchAndSettle({ context, bot, streamMode: "off" });
      expect(sessionRuntime.recordSessionMetaFromInbound).toHaveBeenCalledExactlyOnceWith({
        storePath: context.turn.storePath,
        sessionKey: context.ctxPayload.SessionKey,
        createIfMissing: false,
        keepDeliveryRoute: true,
        ctx: {
          Provider: "telegram",
          ChatType: "direct",
          AccountId: "default",
          To: "telegram:123",
          MessageThreadId: 777,
          ThreadLabel: "Invoice review",
          ThreadLabelSource: "explicit",
        },
      });
      expect(context.turn.recordInboundSession).not.toHaveBeenCalledWith(
        expect.objectContaining({
          ctx: expect.objectContaining({ ThreadLabel: "Invoice review" }),
        }),
      );
      expect(persist).toHaveBeenCalledOnce();
      expect(edit).toHaveBeenCalledOnce();
    },
  );

  it.each(["cached", "session"] as const)(
    "does not overwrite a newer %s title during a confirmed automatic rename",
    async (owner) => {
      mockDefaultSessionEntry({
        sessionId: "s1",
        topicName: "New Thread",
        topicNameSource: "automatic",
      });
      const context = topicContext("Review an invoice", "New Thread");
      const scope = resolveTelegramAccountTopicCacheScope(context.turn.storePath, "default");
      const log = vi.spyOn(runtimeEnv, "logVerbose");
      const bot = createBot();
      vi.spyOn(bot.api, "editForumTopic").mockImplementationOnce(async () => {
        if (owner === "cached") {
          await updateTopicMetadata(123, 777, { name: "Personal" }, scope);
        } else {
          mockDefaultSessionEntry({
            sessionId: "s1",
            topicName: "Personal",
            topicNameSource: "explicit",
          });
        }
        return true as const;
      });
      generateTopicLabel.mockResolvedValue("Invoice review");
      replyWith("Done");
      await dispatchAndSettle({ context, bot, streamMode: "off" });
      expect(log).toHaveBeenCalledWith(`auto-topic-label: ${owner} title changed during rename`);
      if (owner === "cached") {
        expect((await getTopicMetadata(123, 777, scope))?.name).toBe("Personal");
      }
      expect(sessionRuntime.recordSessionMetaFromInbound).not.toHaveBeenCalled();
      expect(context.turn.recordInboundSession).not.toHaveBeenCalledWith(
        expect.objectContaining({
          ctx: expect.objectContaining({ ThreadLabel: "Invoice review" }),
        }),
      );
    },
  );

  it("settles an implicit name when Telegram already has the generated title", async () => {
    replyWith("Done");
    generateTopicLabel.mockResolvedValue("New Thread");
    const bot = createBot();
    const description = "Bad Request: TOPIC_NOT_MODIFIED";
    vi.spyOn(bot.api, "editForumTopic").mockRejectedValueOnce(
      new GrammyError(
        description,
        { ok: false, error_code: 400, description },
        "editForumTopic",
        {},
      ),
    );
    const scope = resolveTelegramAccountTopicCacheScope(createContext().turn.storePath, "default");
    await updateTopicMetadata(123, 777, { name: "New Thread", nameSource: "automatic" }, scope);
    const context = topicContext("Review an invoice", "New Thread");
    await dispatchAndSettle({ context, bot, streamMode: "off" });
    expect(await getTopicMetadata(123, 777, scope)).toMatchObject({ nameSource: "explicit" });
  });

  it.each(["empty", "model error", "Telegram error"])(
    "retries after %s even when the reply has already completed",
    async (failure) => {
      replyWith("Invoice details");
      generateTopicLabel.mockImplementationOnce(async () => {
        if (failure === "model error") {
          throw new Error("model unavailable");
        }
        return failure === "empty" ? null : "Invoice review";
      });
      generateTopicLabel.mockResolvedValue("Invoice review");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      if (failure === "Telegram error") {
        edit.mockRejectedValueOnce(new Error("edit unavailable"));
      }
      const scope = resolveTelegramAccountTopicCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await updateTopicMetadata(123, 777, { name: "New Thread", nameSource: "automatic" }, scope);
      const context = () => topicContext("Review an invoice", "New Thread");
      await dispatchAndSettle({ context: context(), bot, streamMode: "off" });
      expect(generateTopicLabel).toHaveBeenCalledTimes(1);
      if (failure === "Telegram error") {
        expect(edit).toHaveBeenCalledTimes(1);
      }
      mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
      await dispatchAndSettle({ context: context(), bot, streamMode: "off" });
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect(await getTopicMetadata(123, 777, scope)).toMatchObject({ name: "Invoice review" });
      const context2 = topicContext("Check the total", "Invoice review");
      await dispatchAndSettle({ context: context2, bot, streamMode: "off" });
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect(edit).toHaveBeenLastCalledWith(123, 777, { name: "Invoice review" });
    },
  );
});
