import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { drainPendingDeliveries } from "openclaw/plugin-sdk/delivery-queue-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import type { MessagePresentationButton } from "openclaw/plugin-sdk/interactive-runtime";
import { openOpenClawStateDatabase } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  addTestHook,
  initializeGlobalHookRunner,
  readQueuedDeliveryEntriesForTest,
  resetGlobalHookRunner,
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { getSessionBindingService } from "openclaw/plugin-sdk/session-binding-runtime";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  createOpenClawTestState,
  withOpenClawTestState,
  type OpenClawTestState,
} from "openclaw/plugin-sdk/test-state";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getOrCreateAccountThrottler } from "./account-throttler.js";
import { apiThrottler } from "./bot.runtime.js";
import { deliverReplies } from "./bot/delivery.js";
import { telegramPlugin } from "./channel.js";
import { telegramInboundEventDelivery } from "./inbound-event-delivery.js";
import { sendTelegramPayloadMessages } from "./outbound-adapter.js";
import { telegramDurableFinalPolicy } from "./prompt-context-projection.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramAccountThrottlersForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import { reactMessageTelegram, sendLocationTelegram, sendMessageTelegram } from "./send.js";
import {
  resolveTelegramTestUpload,
  useTelegramHttpFixture,
} from "./send.telegram-http.test-support.js";
import { getTopicMetadata, resolveTelegramTopicNameCacheScope } from "./topic-name-cache.js";

const buttonPresentation = (...buttons: MessagePresentationButton[]) => ({
  blocks: [{ type: "buttons" as const, buttons }],
});
const continueButton: MessagePresentationButton = {
  label: "Continue",
  action: { type: "command", command: "/continue" },
};
const pipelineTable = {
  type: "table" as const,
  caption: "Pipeline",
  headers: ["Account", "Total"],
  rows: [["Acme", 12]],
};
const replyMarkup = (...buttons: Array<Record<string, unknown>>) => ({
  inline_keyboard: [buttons],
});
const telegramRegistry = () =>
  createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]);
const approveId = "plugin:123e4567-e89b-12d3-a456-426614174000";
const location = { latitude: 48.858844, longitude: 2.294351 };
const effectId = "5104841245755180586";
const droppedButton = () => ({ label: "Copy manually", value: "x".repeat(65) });
const uploadBytes = async (fields: Record<string, unknown>, key: string) =>
  Buffer.from(await resolveTelegramTestUpload(fields, key).arrayBuffer());

describe("Telegram registered adapter conformance over HTTP", () => {
  const fixture = useTelegramHttpFixture();
  const { cfg, requests, endpoints, rejections, runtime, telegramOutbound } = fixture;
  const expectMethods = (...methods: string[]) =>
    expect(requests.map(({ method }) => method)).toEqual(methods);
  const requestFields = (index = 0) => requests[index]!.fields;
  const expectFields = (expected: Record<string, unknown>, index = 0) =>
    expect(requestFields(index)).toMatchObject(expected);
  type TelegramConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["telegram"]>;
  const accountConfig = (
    name: string,
    account: NonNullable<TelegramConfig["accounts"]>[string],
    defaults: TelegramConfig = {},
  ): OpenClawConfig => ({ channels: { telegram: { ...defaults, accounts: { [name]: account } } } });
  const registeredSend = telegramPlugin.message!.send!.payload!;
  type PayloadOptions = Parameters<typeof registeredSend>[0];
  const sendPayload = (
    body: PayloadOptions["payload"],
    options: Partial<Omit<PayloadOptions, "payload">> = {},
  ) => registeredSend({ cfg, to: "123", text: body.text ?? "", payload: body, ...options });
  let actionCfg: OpenClawConfig;
  const action = (
    name: ChannelMessageActionContext["action"],
    params: Record<string, unknown>,
    options: Partial<ChannelMessageActionContext> = {},
  ) =>
    telegramPlugin.actions!.handleAction!({
      channel: "telegram",
      action: name,
      params,
      cfg: actionCfg,
      conversationReadOrigin: "direct-operator",
      ...options,
    });
  const send = (
    params: Record<string, unknown>,
    options: Partial<ChannelMessageActionContext> = {},
  ) => action("send", { to: "123", ...params }, { skipQueue: true, ...options });
  let bot: typeof fixture.bot;
  let mediaDir: string;
  let photoPath: string;
  beforeEach(() => {
    actionCfg = cfg;
    ({ bot, mediaDir, photoPath } = fixture);
    resetTelegramAccountThrottlersForTest();
    const { botToken } = cfg.channels.telegram;
    for (const token of [botToken, "654321:host-media", "654321:topic-owner"]) {
      getOrCreateAccountThrottler(token, () =>
        apiThrottler({ global: {}, group: { maxConcurrent: 1 }, out: { maxConcurrent: 1 } }),
      );
    }
  });
  afterEach(resetTelegramAccountThrottlersForTest);

  it("checks the bot selected by a private fork again after a token file changes", async () => {
    using capability = vi.spyOn(getSessionBindingService(), "getCapabilities").mockReturnValue({
      adapterAvailable: true,
      bindSupported: true,
      unbindSupported: true,
      placements: ["current"],
    });
    const tokenFile = path.join(mediaDir, "fork.bot");
    const useBot = (value: string) => fs.writeFile(tokenFile, value, { mode: 0o600 });
    const scoped = {
      channels: { telegram: { apiRoot: cfg.channels.telegram.apiRoot, tokenFile } },
    };
    const prepare = telegramPlugin.conversationBindings?.prepareFork;
    assert(prepare);
    await useBot(cfg.channels.telegram.botToken);
    const request = {
      cfg: scoped,
      accountId: "default",
      source: { conversationId: "123:topic:7" },
      channelContext: {
        chat: {
          topicId: 7,
          botUserId: 123456,
          botApiEndpointId: createHash("sha256")
            .update(new URL("/", scoped.channels.telegram.apiRoot).href)
            .digest("hex")
            .slice(0, 32),
        },
      },
      isGroup: false,
      senderId: "123",
      assertCurrent() {},
    };
    const prepared = await prepare(request);
    assert(prepared.ok);
    expect(capability).toHaveBeenCalledOnce();
    const payload = prepared.formatRecap!("Private copy");
    const recap = () => sendPayload(payload, { cfg: scoped, to: "123:topic:89" });

    await useBot("654321:replacement");
    expect((await prepare(request)).ok).toBe(false);
    await expect(prepared.create("agent:main:fork:private")).rejects.toThrow(/account or policy/);
    const { createForumTopicTelegram } = await import("./send-forum-topics.js");
    await expect(
      createForumTopicTelegram("123", "Private", { cfg: scoped, expectedBotUserId: 123456 }),
    ).rejects.toMatchObject({ retryable: false });
    await expect(recap()).rejects.toMatchObject({ retryable: false });
    expect(requests).toEqual([]);

    await useBot("123456:renewed");
    assert(prepared.assertCurrent);
    prepared.assertCurrent();
    await recap();
    expectMethods("sendMessage");
    expectFields({ chat_id: "123", message_thread_id: 89 });
  });

  async function prepareForumRecap() {
    using capability = vi.spyOn(getSessionBindingService(), "getCapabilities").mockReturnValue({
      adapterAvailable: true,
      bindSupported: true,
      unbindSupported: true,
      placements: ["current"],
    });
    const prepareFork = telegramPlugin.conversationBindings?.prepareFork;
    assert(prepareFork, "Telegram must expose /fork through its channel binding contract");
    const prepared = await prepareFork({
      cfg: actionCfg,
      accountId: "default",
      source: { conversationId: "-1000000000123:topic:7" },
      isGroup: true,
      assertCurrent() {},
    });
    if (!prepared.ok) {
      throw new Error(prepared.reason);
    }
    expect(capability).toHaveBeenCalledOnce();
    return prepared;
  }

  it.each([false, true])(
    "renders copied recap as native code without mentions or previews (rich=%s)",
    async (richMessages) => {
      const prepared = await prepareForumRecap();
      const text =
        "User: @someone https://example.invalid/ ![image](https://example.invalid/x.png)\n" +
        "```\nMEDIA:https://example.invalid/a\n[[reply_to:literal]]";
      await sendPayload(prepared.formatRecap!(text), {
        cfg: {
          channels: { telegram: { ...cfg.channels.telegram, richMessages, linkPreview: true } },
        },
      });
      expect(requests).toHaveLength(1);
      const fields = requestFields();
      if (richMessages) {
        expect(fields.rich_message).toMatchObject({ skip_entity_detection: true });
        expect(JSON.stringify(fields.rich_message)).toContain("MEDIA:https://example.invalid/a");
        expect(JSON.stringify(fields.rich_message)).not.toContain('"type":"mention"');
      } else {
        expect(fields.link_preview_options).toEqual({ is_disabled: true });
        expect(fields.text).toContain("<pre>");
        expect(fields.text).toContain("[[reply_to:literal]]");
        expect(fields.text).not.toContain("<a href");
      }
    },
  );

  it("sends decimal labels for nested Markdown lists and HTML list starts", async () => {
    const text = [
      "- parent",
      "  1. first",
      "  2. second",
      "",
      '<ol start="3"><li>third</li><li>fourth</li></ol>',
    ].join("\n");
    await sendPayload(
      { text },
      { cfg: { channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } } },
    );
    expectMethods("sendRichMessage");
    expectFields({
      rich_message: {
        blocks: [
          {
            type: "list",
            items: [
              {
                blocks: [
                  { type: "paragraph", text: "parent" },
                  {
                    type: "list",
                    items: [
                      { type: "1", value: 1 },
                      { type: "1", value: 2 },
                    ],
                  },
                ],
              },
            ],
          },
          {
            type: "list",
            items: [
              { type: "1", value: 3 },
              { type: "1", value: 4 },
            ],
          },
        ],
      },
    });
  });

  it("rejects ambiguous account ownership before dispatch and sends with an explicit owner", async () => {
    const ownerCfg: OpenClawConfig = {
      ...cfg,
      agents: { ownership: "explicit", entries: { main: {}, other: {} } },
    };
    const sendControl = () =>
      sendPayload({ text: "Owner routing control" }, { cfg: ownerCfg, accountId: "default" });
    await expect(sendControl()).rejects.toMatchObject({
      name: "PlatformMessageNotDispatchedError",
      retryable: false,
      message: expect.stringContaining("no explicit owner"),
    });
    expect(requests).toEqual([]);

    ownerCfg.bindings = [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }];
    await sendControl();
    expectMethods("sendMessage");
    expect(requests[0]!.fields.text).toBe("Owner routing control");
  });

  it.each([
    [false, "123", effectId],
    [true, "123", effectId],
    [true, "-1001", undefined],
  ] as const)(
    "delivers selected-account presentations with explicit HTML=%s to %s",
    async (html, to, expectedEffect) => {
      await sendPayload(
        {
          presentation: { blocks: [pipelineTable, ...buttonPresentation(continueButton).blocks] },
          channelData: { telegram: { messageEffectId: effectId } },
        },
        {
          to,
          cfg: accountConfig(
            "selected",
            { botToken: cfg.channels.telegram.botToken, richMessages: true },
            { ...cfg.channels.telegram, richMessages: false, linkPreview: false },
          ),
          accountId: "selected",
          ...(html ? { formatting: { parseMode: "HTML" as const } } : {}),
        },
      );
      expectMethods(html ? "sendMessage" : "sendRichMessage");
      expect(requestFields().message_effect_id).toBe(expectedEffect);
      const fields = requests[0]!.fields;
      if (!html) {
        expect(fields.rich_message).toMatchObject({
          skip_entity_detection: true,
          blocks: [{ type: "table", caption: "Pipeline" }],
        });
      } else {
        expect(fields.text).toContain("Pipeline");
        expect(fields.text).toContain("Account: Acme");
        expect(fields.text).toContain("Total: 12");
        expect(fields.text).not.toContain("<table");
        expect(fields.link_preview_options).toEqual({ is_disabled: true });
      }
      expect(fields.reply_markup).toEqual(
        replyMarkup({ text: "Continue", callback_data: "tgcmd:/continue" }),
      );
    },
  );

  it.each(["host", "legacy", "album"])("keeps %s media under host custody", async (mode) => {
    await withOpenClawTestState({ prefix: "telegram-registered-media-" }, async () => {
      setActivePluginRegistry(telegramRegistry());
      const selectedCfg = accountConfig(
        "media",
        { botToken: "654321:host-media", apiRoot: cfg.channels.telegram.apiRoot },
        { botToken: "123456:wrong-account", apiRoot: "http://127.0.0.1:1" },
      );
      const bytes = Buffer.concat([await fs.readFile(photoPath), Buffer.from("host-custody")]);
      const mediaAccess = {
        localRoots: [mediaDir],
        workspaceDir: mediaDir,
        readFile: async () => bytes,
      };
      const options = { cfg: selectedCfg, accountId: "media" };
      const album = mode === "album";
      const host = mode === "host";
      try {
        const albumResult = album
          ? await sendPayload(
              {
                text: "album caption",
                mediaUrls: ["", photoPath, "", path.join(mediaDir, "second.png")],
                channelData: { telegram: { quoteText: "quoted caption" } },
              },
              {
                ...options,
                mediaAccess,
                threadId: "77",
                replyToId: "888",
                replyToIdSource: "implicit",
                replyToMode: "first",
                silent: true,
              },
            )
          : undefined;
        if (!album) {
          const hostParams = {
            replyToMessageId: 888,
            threadId: 77,
            silent: true,
            presentation: buttonPresentation(
              { ...continueButton, style: "primary" },
              {
                label: "Allow Always",
                action: { type: "command", command: `/approve ${approveId} allow-always` },
              },
              { label: "Launch", web_app: { url: "https://example.com/app" }, style: "success" },
            ),
            mediaAccess: { localRoots: ["/model"], readFile: async () => Buffer.from("model") },
          };
          await send(
            { message: `${mode} caption`, mediaUrl: photoPath, ...(host ? hostParams : {}) },
            {
              ...options,
              conversationReadOrigin: undefined,
              ...(host
                ? { mediaAccess, mediaReadFile: async () => Buffer.from("legacy-owned") }
                : { mediaLocalRoots: [mediaDir], mediaReadFile: async () => bytes }),
            },
          );
        }
        const method = album ? "sendMediaGroup" : "sendPhoto";
        expectMethods(method);
        expect(endpoints).toEqual([`/bot654321:host-media/${method}`]);
        const fields = requestFields();
        const media: Array<{ media: string; caption?: string }> = album
          ? (JSON.parse(String(fields.media)) as Array<{ media: string; caption?: string }>)
          : [{ media: String(fields.photo) }];
        const uploads = media.map((part) =>
          resolveTelegramTestUpload({ ...fields, part: part.media }, "part"),
        );
        expect(uploads.map((file) => file.name)).toEqual(
          album ? ["pixel.png", "second.png"] : ["pixel.png"],
        );
        for (const upload of uploads) {
          expect(Buffer.from(await upload.arrayBuffer())).toEqual(bytes);
        }
        if (album) {
          expect(media.map((part) => part.caption ?? null)).toEqual(["album caption", null]);
          expect(JSON.parse(String(fields.reply_parameters))).toMatchObject({ message_id: 888 });
          expect(albumResult!.receipt).toMatchObject({
            platformMessageIds: ["1001", "1002"],
            primaryPlatformMessageId: "1001",
          });
          expect(albumResult!.receipt.parts).toMatchObject([
            { platformMessageId: "1001", kind: "media" },
            { platformMessageId: "1002", kind: "media" },
          ]);
        }
        if (host || album) {
          expectFields({ message_thread_id: "77", disable_notification: "true" });
        }
        if (host) {
          expectFields({ reply_to_message_id: "888" });
          expect(JSON.parse(String(fields.reply_markup))).toEqual(
            replyMarkup(
              { text: "Continue", callback_data: "tgcmd:/continue", style: "primary" },
              { text: "Allow Always", callback_data: `/approve ${approveId} always` },
              { text: "Launch", web_app: { url: "https://example.com/app" }, style: "success" },
            ),
          );
        }
      } finally {
        resetPluginRuntimeStateForTest();
      }
    });
  });

  it.each([
    ["adapter", "answer", "777", 777, "all", undefined, false],
    ["adapter", "", "777", 777, "all", undefined, false],
    ["adapter", "answer", "invalid", undefined, "all", "target", true],
    ["adapter", "must not send", "777", undefined, "all", "api", true],
    ["stream", "must not send", "777", undefined, "all", "api", true],
    ["stream", "answer", 777, 777, "off", undefined, false],
    ["stream", "answer", "777", 777, "all", undefined, false],
    ["stream", "", undefined, 888, "all", undefined, false],
    ["stream", "must not send", "0", undefined, "all", "target", false],
  ] as const)(
    "delivers %s reaction text=%j nested=%s target=%s mode=%s failure=%s media=%s",
    async (entry, text, nested, target, mode, failure, media) => {
      if (failure === "api") {
        rejections.push("Bad Request: REACTION_INVALID");
      }
      const payload = {
        text,
        ...(media ? { mediaUrl: photoPath } : {}),
        ...(entry === "stream" || failure === "api" ? { replyToId: "888" } : {}),
        channelData: { telegram: { reaction: { emoji: "👍", replyToId: nested } } },
      };
      if (entry === "adapter") {
        const dispatches: number[] = [];
        const delivery = telegramOutbound.sendPayload!({
          cfg,
          to: "123",
          text,
          onPlatformSendDispatch: async () => {
            dispatches.push(requests.length);
          },
          ...(failure === "api" ? {} : { replyToId: "888" }),
          payload,
        });
        if (failure) {
          await expect(delivery).rejects.toThrow(
            failure === "target" ? /reply target/ : /Reaction unavailable/,
          );
        } else {
          await delivery;
        }
        expect(dispatches).toEqual(requests.map((_, index) => index));
      } else {
        const result = await deliverReplies({
          cfg,
          bot,
          runtime,
          chatId: "123",
          token: cfg.channels.telegram.botToken,
          replies: [payload],
          replyToMode: mode,
          textLimit: 4000,
        });
        expect(result.delivered).toBe(!failure);
      }
      if (failure) {
        expect(requests.map(({ method }) => method)).toEqual(
          failure === "api" ? ["setMessageReaction"] : [],
        );
      } else {
        expect(requests.map(({ method }) => method)).toEqual(
          text ? ["setMessageReaction", "sendMessage"] : ["setMessageReaction"],
        );
        expectFields({ message_id: target, reaction: [{ type: "emoji", emoji: "👍" }] });
        if (text) {
          expect(requests[1]!.fields).toMatchObject({ text: "answer" });
          expect(requests[1]!.fields.reply_to_message_id).toBe(mode === "all" ? 888 : undefined);
        }
      }
    },
  );

  it.each(["revoked", "aborted"] as const)(
    "fences the adapter reaction prelude when dispatch is %s",
    async (state) => {
      const controller = new AbortController();
      const revoked = new Error("reaction authority revoked");
      let active = true;
      await expect(
        telegramOutbound.sendPayload!({
          cfg,
          to: "123",
          text: "must not send",
          payload: {
            text: "must not send",
            mediaUrl: photoPath,
            channelData: { telegram: { reaction: { emoji: "👍", replyToId: "777" } } },
          },
          signal: controller.signal,
          onPlatformSendDispatch: async () => {
            await Promise.resolve();
            if (state === "aborted") {
              controller.abort(revoked);
            } else {
              active = false;
            }
          },
          assertDirectAdapterHandoff: () => {
            if (!active) {
              throw revoked;
            }
          },
        }),
      ).rejects.toBe(revoked);
      expect(requests).toEqual([]);
    },
  );

  it("keeps the payload preview veto over an explicit send default", async () => {
    await sendTelegramPayloadMessages({
      send: sendMessageTelegram,
      sendLocation: sendLocationTelegram,
      react: reactMessageTelegram,
      to: "123",
      baseOpts: { cfg, linkPreview: true },
      payload: {
        text: "https://example.invalid/info",
        channelData: { telegram: { linkPreview: false } },
      },
    });
    expectMethods("sendMessage");
    expect(requestFields().link_preview_options).toEqual({ is_disabled: true });
  });

  it("keeps the native reply on the location after its origin marker", async () => {
    await sendPayload(
      {
        text: "[origin: another conversation]",
        location: { ...location, accuracy: 5 },
        channelData: {
          telegram: { quoteText: "exact quote", messageEffectId: effectId, linkPreview: false },
        },
      },
      { replyToId: "888" },
    );
    expectMethods("sendMessage", "sendLocation");
    expect(requests[0]!.fields.text).toBe("[origin: another conversation]");
    expect(requestFields().link_preview_options).toEqual({ is_disabled: true });
    expect(requests[0]!.fields.reply_parameters).toBeUndefined();
    expect(requests[0]!.fields.reply_to_message_id).toBeUndefined();
    expect(requestFields().message_effect_id).toBeUndefined();
    expectFields(
      {
        ...location,
        reply_parameters: { message_id: 888, quote: "exact quote" },
        horizontal_accuracy: 5,
        message_effect_id: effectId,
      },
      1,
    );
  });

  it("routes a registered poll through a legacy topic destination", async () => {
    const result = await telegramOutbound.sendPoll!({
      cfg,
      to: "telegram:group:-1001:topic:77",
      poll: { question: "Ready?", options: ["Yes", "No"] },
      isAnonymous: true,
    });
    expectMethods("sendPoll");
    expectFields({
      chat_id: "-1001",
      message_thread_id: 77,
      question: "Ready?",
      is_anonymous: true,
    });
    expect(result.pollId).toBe("http-poll");
  });

  describe("registered durable action delivery", () => {
    let state: OpenClawTestState;
    beforeEach(async () => {
      state = await createOpenClawTestState({ layout: "state-only", prefix: "telegram-actions-" });
      actionCfg = structuredClone(cfg);
      actionCfg.session = { store: path.join(state.stateDir, "{agentId}", "sessions.json") };
      setTelegramPluginStateRuntimeForTests();
      setActivePluginRegistry(telegramRegistry());
    });
    afterEach(async () => {
      resetGlobalHookRunner();
      resetPluginRuntimeStateForTest();
      resetTelegramTopicNameCacheForTest();
      clearTelegramRuntimeForTest();
      await state.cleanup();
    });

    it.each([
      ["requested topic", 77, false, "77"],
      ["non-forum reply chain", undefined, false, undefined],
      ["forum topic reply", undefined, true, "99"],
    ] as const)(
      "commits a registered send before HTTP and preserves its provider receipt (%s)",
      async (_name, requestedTopic, forum, observedThread) => {
        const to = requestedTopic ? `-1001:topic:${requestedTopic}` : "-1001";
        fixture.responseFor = (method) =>
          method === "sendMessage"
            ? {
                message_id: 102,
                date: 1_700_000_000,
                chat: { id: -1001, type: "supergroup", title: "Fixture group" },
                message_thread_id: requestedTopic ?? 99,
                ...(forum ? { is_topic_message: true } : {}),
              }
            : undefined;
        let queued: unknown;
        const result = await action(
          "send",
          { to, message: "durable answer", quoteText: " \nquoted text  " },
          {
            sessionKey: `agent:main:telegram:group:${to}`,
            reply: { replyToId: "456", source: "implicit", mode: "first" },
            onPlatformSendDispatch: async () => {
              expect(requests).toEqual([]);
              queued = readQueuedDeliveryEntriesForTest(state.stateDir);
            },
          },
        );
        expect(queued).toMatchObject([{ channel: "telegram", to, retryCount: 0 }]);
        expectMethods("sendMessage");
        expectFields({
          chat_id: "-1001",
          text: "durable answer",
          reply_parameters: { message_id: 456, quote: " \nquoted text  " },
        });
        expect(requestFields().message_thread_id).toBe(requestedTopic);
        expect(result.details).toMatchObject({ ok: true, messageId: "102", chatId: "-1001" });
        const receipt = asNullableRecord(asNullableRecord(result.details)?.receipt);
        expect([receipt?.threadId, receipt?.replyToId]).toEqual([observedThread, "456"]);
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    async function queueForRecovery(
      payload: PayloadOptions["payload"],
      route: Pick<
        Parameters<typeof sendDurableMessageBatch>[0],
        "to" | "threadId" | "session" | "retryAmbiguousFinalText" | "transcriptRoute"
      >,
    ) {
      const result = await sendDurableMessageBatch({
        cfg: actionCfg,
        channel: "telegram",
        accountId: "default",
        ...route,
        replyPayloadSendingHook: {
          kind: "final",
          channel: "telegram",
          context: { channelId: "telegram", accountId: "default", conversationId: route.to },
        },
        payloads: [payload],
        onPlatformSendDispatch: async () => {
          throw new PlatformMessageNotDispatchedError("transport busy", {
            cause: new Error("not sent"),
            retryable: true,
          });
        },
      });
      expect(result.status).toBe("failed");
      expect(requests).toEqual([]);
      return readQueuedDeliveryEntriesForTest(state.stateDir);
    }

    async function drainRecap() {
      const warn = vi.fn();
      await drainPendingDeliveries({
        drainKey: "telegram:recap",
        logLabel: "queued Telegram recap",
        stateDir: state.stateDir,
        cfg: actionCfg,
        log: { info: () => {}, warn, error: () => {} },
        selectEntry: () => ({ match: true, bypassBackoff: true }),
      });
      return warn;
    }

    it.each([
      ["public forum", "-1001:topic:89", null],
      ["ordinary group", "-1001", undefined],
      ["ordinary private chat", "123", undefined],
      ["channel inbox", "-1001:direct-topic:89", undefined],
    ] as const)("selects the delivery owner for a %s", async (_, to, owner) => {
      const admission = telegramDurableFinalPolicy.admitDeferredDelivery({
        cfg: {},
        channel: "telegram",
        to,
        phase: "live",
      });
      expect(admission.status).toBe("allowed");
      if (owner === undefined) {
        expect(admission).toStrictEqual({ status: "allowed" });
      } else {
        assert("prepareDeliveryThreadOwner" in admission && admission.prepareDeliveryThreadOwner);
        expect(await admission.prepareDeliveryThreadOwner()).toBe(owner);
      }
    });

    it("prepares a file-backed private owner off the main thread on each selection", async () => {
      const tokenFile = path.join(mediaDir, "owner.bot");
      const save = (value: string) => fs.writeFile(tokenFile, value, { mode: 0o600 });
      const secret = await import("openclaw/plugin-sdk/secret-file-runtime");
      using sync = vi.spyOn(secret, "tryReadSecretFileSync");
      const worker = await import("openclaw/plugin-sdk/secret-file");
      using read = vi.spyOn(worker, "readSecretFile");
      const admission = telegramDurableFinalPolicy.admitDeferredDelivery({
        cfg: accountConfig("work", { tokenFile }, { botToken: "111111:parent" }),
        accountId: "work",
        channel: "telegram",
        to: "123",
        threadId: 89,
        phase: "live",
      });
      assert("prepareDeliveryThreadOwner" in admission && admission.prepareDeliveryThreadOwner);
      const prepare = admission.prepareDeliveryThreadOwner;
      expect(read).not.toHaveBeenCalled();
      for (const [id, label] of [
        ["123456", "initial"],
        ["123456", "renewed"],
        ["654321", "replacement"],
      ] as const) {
        await save(id + ":" + label);
        expect(await prepare()).toBe(id);
      }
      await fs.unlink(tokenFile);
      await expect(prepare()).rejects.toThrow("Cannot verify the Telegram bot");
      expect(read).toHaveBeenCalledTimes(4);
      expect(read).toHaveBeenLastCalledWith(tokenFile, "Telegram bot token", {
        rejectSymlink: true,
      });
      expect(sync).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
    });

    it.each([
      ["embedded", "123:topic:89", undefined],
      ["split", "123", 89],
    ] as const)("refuses to prepare an unverified private topic (%s)", async (_, to, threadId) => {
      const tokenFile = path.join(
        mediaDir,
        "unavailable-" + (threadId ? "split" : "embedded") + ".bot",
      );
      actionCfg.channels = { telegram: { apiRoot: cfg.channels.telegram.apiRoot, tokenFile } };
      const registry = telegramRegistry();
      const rewrite = vi.fn(() => ({ payload: { text: "Ready" } }));
      addTestHook({
        registry,
        pluginId: "edit",
        hookName: "reply_payload_sending",
        handler: rewrite,
      });
      initializeGlobalHookRunner(registry);
      const result = await sendDurableMessageBatch({
        cfg: actionCfg,
        channel: "telegram",
        accountId: "default",
        to,
        threadId,
        replyPayloadSendingHook: {
          kind: "final",
          channel: "telegram",
          context: { channelId: "telegram", accountId: "default", conversationId: to },
        },
        payloads: [{ text: "Private" }],
      });
      expect(result).toMatchObject({
        status: "failed",
        error: expect.objectContaining({
          message: expect.stringContaining("Cannot verify the Telegram bot"),
        }),
      });
      expect(rewrite).not.toHaveBeenCalled();
      expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      await fs.writeFile(tokenFile, "654321:replacement", { mode: 0o600 });
      await drainRecap();
      expect(requests).toEqual([]);
    });

    it.each([
      ["embedded", "-1001:topic:89", undefined, true],
      ["split", "-1001", 89, true],
      ["matching", "-1001:topic:89", "89", true],
      ["replacement bot", "-1001:topic:89", undefined, false],
    ] as const)(
      "binds a queued forum send without a transcript route (%s)",
      async (_, to, threadId, moved) => {
        const account = actionCfg.channels!.telegram!;
        const root = cfg.channels.telegram.apiRoot;
        const entries = await queueForRecovery({ text: "Ready" }, { to, threadId });
        const endpoint = createHash("sha256")
          .update(new URL(root.replace(/\/+$/u, "") + "/").href)
          .digest("hex")
          .slice(0, 32);
        expect(entries).toHaveLength(1);
        expect(entries[0]).not.toHaveProperty("preparedBatch.threadOwnerId");
        if (moved) {
          account.apiRoot = root + "/other";
        } else {
          account.botToken = "654321:replacement";
        }
        const warn = await drainRecap();
        if (moved) {
          expect(requests).toEqual([]);
          expect(warn).toHaveBeenCalledWith(expect.stringContaining("Bot API endpoint changed"));
        } else {
          expect(endpoints).toEqual(["/bot654321:replacement/sendMessage"]);
          expectFields({ chat_id: "-1001", message_thread_id: 89, text: "Ready" });
        }
        expect(entries[0]).toHaveProperty("preparedBatch.deliveryThreadOwnerId", endpoint);
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    async function selectTopic(to = "123:topic:89", separate = false) {
      const tokenFile = path.join(mediaDir, "route.bot");
      const useBot = (token: string) => fs.writeFile(tokenFile, token, { mode: 0o600 });
      await useBot(cfg.channels.telegram.botToken);
      const account = { apiRoot: cfg.channels.telegram.apiRoot, tokenFile };
      actionCfg.channels = { telegram: account };
      const accountId = "default";
      const transcriptRoute = await telegramPlugin.messaging!.resolveOutboundSessionRoute!({
        cfg: actionCfg,
        accountId,
        agentId: "main",
        target: to,
        ...(separate && { threadId: 89 }),
      });
      assert(transcriptRoute);
      if (separate) {
        expect(transcriptRoute.threadOwnerId).toBeUndefined();
      } else {
        expect(transcriptRoute.threadOwnerId).toBeDefined();
      }
      return { useBot, account, route: { to, threadId: 89, transcriptRoute } };
    }

    it.each(["text", "location", "preface", "reaction", "plugin"] as const)(
      "keeps a replacement bot out of an addressed topic send (%s)",
      async (kind) => {
        const { useBot, route } = await selectTopic();
        await useBot("654321:replacement");
        if (kind === "plugin") {
          await expect(
            send({ to: route.to, message: "Approved" }, { transcriptRoute: route.transcriptRoute }),
          ).rejects.toThrow(/Telegram bot changed/);
        } else {
          const onDeliveryResult = vi.fn();
          const phases: string[] = [];
          const result = await sendDurableMessageBatch({
            cfg: actionCfg,
            channel: "telegram",
            accountId: "default",
            ...route,
            onDeliveryResult,
            onPlatformSendDispatch: async () => {
              phases.push("check");
            },
            withDirectAdapterHandoff: (initiate) => {
              phases.push("adapter");
              return initiate();
            },
            payloads: [
              kind === "reaction"
                ? { channelData: { telegram: { reaction: { emoji: "👍", replyToId: "777" } } } }
                : kind === "text"
                  ? { text: "Approved" }
                  : { location, ...(kind === "preface" && { text: "Visit" }) },
            ],
          });
          expect(result).toMatchObject({
            status: "failed",
            error: expect.objectContaining({
              message: expect.stringContaining("Telegram bot changed"),
            }),
          });
          expect(phases).toEqual(["check", "adapter"]);
          expect(onDeliveryResult).not.toHaveBeenCalled();
        }
        expect(requests).toEqual([]);
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it.each([
      ["addressed", "123:topic:89", "original"],
      ["addressed", "123:topic:89", "renewed"],
      ["addressed", "123:topic:89", "replaced"],
      ["addressed", "123:topic:89", "moved"],
      ["addressed", "-1001:topic:89", "forum"],
      ["split", "123", "renewed"],
      ["split", "123", "replaced"],
      ["split", "123", "moved"],
      ["split", "123:topic:77", "renewed"],
      ["split", "123:topic:77", "replaced"],
      ["split", "123:topic:77", "moved"],
      ["embedded", "123:topic:89", "renewed"],
      ["embedded", "123:topic:89", "replaced"],
      ["embedded", "123:topic:89", "moved"],
      ["matching", "123:topic:89", "renewed"],
      ["matching", "123:topic:89", "replaced"],
      ["matching", "123:topic:89", "moved"],
    ] as const)(
      "keeps the selected thread owner across hook replacement and queue recovery (%s at %s, %s)",
      async (source, to, change) => {
        const forum = change === "forum";
        const separate = source === "split";
        const omittedRoute = source === "embedded" || source === "matching";
        const { useBot, account, route } = await selectTopic(to, separate);
        const registry = telegramRegistry();
        const rewrite = vi.fn(() => ({ payload: { text: "Ready" } }));
        addTestHook({
          registry,
          pluginId: "edit",
          hookName: "reply_payload_sending",
          handler: rewrite,
        });
        initializeGlobalHookRunner(registry);
        const destination = omittedRoute
          ? { to, ...(source === "matching" ? { threadId: 89 } : {}) }
          : route;
        const entries = await queueForRecovery(
          { text: "Draft" },
          { ...destination, retryAmbiguousFinalText: true },
        );
        expect(entries).toMatchObject([
          {
            retryAmbiguousFinalText: true,
            preparedBatch: {
              entries: [{ payload: { text: "Ready" } }],
            },
          },
        ]);
        if (separate || omittedRoute) {
          const endpoint = createHash("sha256")
            .update(new URL(account.apiRoot.replace(/\/+$/u, "") + "/").href)
            .digest("hex")
            .slice(0, 32);
          expect(entries[0]).toHaveProperty(
            "preparedBatch.deliveryThreadOwnerId",
            `123456.${endpoint}`,
          );
          expect(entries[0]).not.toHaveProperty("preparedBatch.threadOwnerId");
        } else {
          expect(entries[0]).toHaveProperty(
            "preparedBatch.threadOwnerId",
            route.transcriptRoute.threadOwnerId,
          );
          expect(entries[0]).not.toHaveProperty("preparedBatch.deliveryThreadOwnerId");
        }
        expect(entries[0]).not.toHaveProperty("preparedBatch.entries.0.payload.channelData");
        expect(JSON.stringify(entries)).not.toContain(cfg.channels.telegram.botToken);
        if (change === "moved") {
          account.apiRoot += "/other";
        } else if (change !== "original") {
          await useBot(change === "renewed" ? "123456:renewed" : "654321:replacement");
        }
        const warn = await drainRecap();
        expect(rewrite).toHaveBeenCalledOnce();
        if (change === "replaced" || change === "moved") {
          expect(requests).toEqual([]);
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(
              change === "moved" ? "Bot API endpoint changed" : "Telegram bot changed",
            ),
          );
        } else {
          expectMethods("sendMessage");
          const recipient = forum
            ? "654321:replacement"
            : change === "original"
              ? cfg.channels.telegram.botToken
              : "123456:renewed";
          expect(endpoints).toEqual([`/bot${recipient}/sendMessage`]);
          expectFields({ chat_id: forum ? "-1001" : "123", message_thread_id: 89, text: "Ready" });
        }
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it.each(["123", "123:topic:77"])(
      "checks a separately addressed private thread before live dispatch (%s)",
      async (to) => {
        const { useBot, route } = await selectTopic(to, true);
        const registry = telegramRegistry();
        const replace = vi.fn(async () => {
          await useBot("654321:replacement");
          return { payload: { text: "Ready" } };
        });
        addTestHook({
          registry,
          pluginId: "edit",
          hookName: "reply_payload_sending",
          handler: replace,
        });
        initializeGlobalHookRunner(registry);
        const result = await sendDurableMessageBatch({
          cfg: actionCfg,
          channel: "telegram",
          accountId: "default",
          ...route,
          replyPayloadSendingHook: {
            kind: "final",
            channel: "telegram",
            context: { channelId: "telegram", accountId: "default", conversationId: to },
          },
          payloads: [{ text: "Draft" }],
        });
        expect(replace).toHaveBeenCalledOnce();
        expect(result).toMatchObject({
          status: "failed",
          error: expect.objectContaining({
            message: expect.stringContaining("Telegram bot changed"),
          }),
        });
        expect(requests).toEqual([]);
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    async function preparePrivateRecap() {
      using capability = vi.spyOn(getSessionBindingService(), "getCapabilities").mockReturnValue({
        adapterAvailable: true,
        bindSupported: true,
        unbindSupported: true,
        placements: ["current"],
      });
      const account = actionCfg.channels!.telegram!;
      const prefix = new URL(account.apiRoot!.replace(/\/+$/u, "") + "/").href;
      const botApiEndpointId = createHash("sha256").update(prefix).digest("hex").slice(0, 32);
      const prepare = telegramPlugin.conversationBindings?.prepareFork;
      assert(prepare);
      const prepared = await prepare({
        cfg: actionCfg,
        accountId: "default",
        source: { conversationId: "123:topic:7" },
        channelContext: { chat: { topicId: 7, botUserId: 123456, botApiEndpointId } },
        isGroup: false,
        senderId: "123",
        assertCurrent() {},
      });
      assert(prepared.ok);
      expect(capability).toHaveBeenCalledOnce();
      return { account, prefix, botApiEndpointId, prepared };
    }

    it.each([
      ["text", 2, "sent"],
      ["twice", 2, "failed"],
      ["moved", 1, "failed"],
      ["preview", 1, "failed"],
      ["effect", 1, "failed"],
      ["button", 1, "failed"],
      ["original", 1, "failed"],
    ] as const)(
      "preserves the retry budget of the approved forum recap (%s)",
      async (change, attempts, status) => {
        const prepared = await prepareForumRecap();
        const registry = telegramRegistry();
        const rewrite = vi.fn(() =>
          change === "original"
            ? undefined
            : {
                payload: {
                  text: "Copied context",
                  ...(change === "preview" && {
                    channelData: { telegram: { linkPreview: false } },
                  }),
                  ...(change === "effect" && {
                    channelData: { telegram: { messageEffectId: effectId } },
                  }),
                  ...(change === "button" && { presentation: buttonPresentation(continueButton) }),
                },
              },
        );
        addTestHook({
          registry,
          pluginId: "edit",
          hookName: "reply_payload_sending",
          handler: rewrite,
        });
        initializeGlobalHookRunner(registry);
        const payload = setReplyPayloadMetadata(prepared.formatRecap!("Forum copy"), {
          bindDeliveryChannelData: prepared.bindRecapDelivery,
        });
        const to = "-1000000000123:topic:89";
        const retryFlags: unknown[] = [];
        fixture.handleRequest = () => {
          const [queued] = readQueuedDeliveryEntriesForTest(state.stateDir);
          retryFlags.push(queued?.retryAmbiguousFinalText);
          if (change === "moved") {
            actionCfg.channels!.telegram!.apiRoot += "/changed";
          }
          return false;
        };
        rejections.push({ resetConnection: true });
        if (change === "twice") {
          rejections.push({ resetConnection: true });
        }
        const result = await sendDurableMessageBatch({
          cfg: actionCfg,
          channel: "telegram",
          accountId: "default",
          to,
          threadId: "89",
          session: {
            key: "agent:main:fork:copy",
            agentId: "main",
            conversationType: "group",
            conversationKind: "group",
          },
          deliveryRetryOwner: "caller",
          retryAmbiguousFinalText: true,
          replyPayloadSendingHook: {
            kind: "final",
            channel: "telegram",
            context: { channelId: "telegram", accountId: "default", conversationId: to },
          },
          payloads: [payload],
        });
        await drainRecap();
        expect(rewrite).toHaveBeenCalledOnce();
        expect(requests).toHaveLength(attempts);
        expect(endpoints).toEqual(
          Array(attempts).fill("/bot" + cfg.channels.telegram.botToken + "/sendMessage"),
        );
        expect(retryFlags).toEqual(
          Array(attempts).fill(attempts === 2 || change === "moved" ? true : undefined),
        );
        expectFields({
          chat_id: "-1000000000123",
          message_thread_id: 89,
          link_preview_options: { is_disabled: true },
        });
        if (change !== "original") {
          expectFields({ text: "Copied context" });
        }
        if (attempts === 2) {
          expect(requests[1]).toEqual(requests[0]);
        }
        expect(result.status).toBe(status);
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it.each(["bot", "endpoint"] as const)(
      "rejects a prebound recap when the %s changes before split admission",
      async (change) => {
        const { account, prefix, prepared } = await preparePrivateRecap();
        const payload = setReplyPayloadMetadata(prepared.formatRecap!("Private copy"), {
          bindDeliveryChannelData: prepared.bindRecapDelivery,
        });
        if (change === "bot") {
          account.botToken = "654321:replacement";
        } else {
          account.apiRoot = prefix + "other";
        }
        const result = await sendDurableMessageBatch({
          cfg: actionCfg,
          channel: "telegram",
          accountId: "default",
          to: "123",
          threadId: 89,
          payloads: [payload],
        });
        expect(requests).toEqual([]);
        expect(result).toMatchObject({
          status: "failed",
          error: expect.objectContaining({
            message: expect.stringContaining("saved Telegram recipient conflicts"),
          }),
        });
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it("refuses an attachment when the prepared route conflicts with its recipient", async () => {
      const { account, botApiEndpointId, prepared } = await preparePrivateRecap();
      account.botToken = "654321:replacement";
      await expect(
        sendPayload(
          { ...prepared.formatRecap!("Private copy"), mediaUrl: photoPath },
          {
            cfg: actionCfg,
            mediaLocalRoots: [mediaDir],
            threadId: 89,
            threadOwnerId: `654321.${botApiEndpointId}`,
          },
        ),
      ).rejects.toMatchObject({ retryable: false });
      expect(requests).toEqual([]);
    });

    it("rejects a queued recap whose two saved recipients disagree", async () => {
      const { account, botApiEndpointId, prepared } = await preparePrivateRecap();
      const [entry] = await queueForRecovery(prepared.formatRecap!("Private copy"), {
        to: "123",
        threadId: 89,
      });
      assert(typeof entry?.id === "string");
      account.botToken = "654321:replacement";
      const { db } = openOpenClawStateDatabase();
      const updated = db
        .prepare(
          `UPDATE delivery_queue_entries
          SET entry_json = json_set(entry_json, '$.preparedBatch.deliveryThreadOwnerId', ?)
          WHERE id = ? AND status = 'pending'`,
        )
        .run(`654321.${botApiEndpointId}`, entry.id);
      expect(updated.changes).toBe(1);
      const warn = await drainRecap();
      expect(requests).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("saved Telegram recipient conflicts"),
      );
      expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
    });

    it.each(["removed", "replaced"] as const)(
      "retains the original recipient after a reply hook %s the recap data",
      async (change) => {
        const { account, prefix, botApiEndpointId, prepared } = await preparePrivateRecap();
        const registry = telegramRegistry();
        const rewrite = vi.fn(() => ({
          payload: {
            text: "Redacted copy",
            ...(change === "replaced"
              ? {
                  channelData: {
                    telegram: {
                      expectedApiEndpointId: "telegram",
                      expectedBotUserId: 654321,
                      linkPreview: true,
                      messageEffectId: "123",
                    },
                  },
                }
              : {}),
          },
        }));
        addTestHook({
          registry,
          pluginId: "edit",
          hookName: "reply_payload_sending",
          handler: rewrite,
        });
        initializeGlobalHookRunner(registry);
        const payload = setReplyPayloadMetadata(prepared.formatRecap!("Private copy"), {
          bindDeliveryChannelData: prepared.bindRecapDelivery,
        });
        const entries = await queueForRecovery(payload, { to: "123", threadId: 89 });
        expect(rewrite).toHaveBeenCalledOnce();
        expect(entries).toMatchObject([
          {
            preparedBatch: {
              entries: [
                {
                  replyHookChanged: true,
                  payload: {
                    text: "Redacted copy",
                    channelData: {
                      telegram: {
                        expectedApiEndpointId: botApiEndpointId,
                        expectedBotUserId: 123456,
                        linkPreview: false,
                        ...(change === "replaced" ? { messageEffectId: "123" } : {}),
                      },
                    },
                  },
                },
              ],
            },
          },
        ]);
        if (change === "replaced") {
          account.apiRoot = prefix + "test";
        } else {
          account.botToken = "654321:replacement";
        }
        const warn = await drainRecap();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            change === "replaced" ? "Telegram Bot API endpoint changed" : "Telegram bot changed",
          ),
        );
        expect(requests).toEqual([]);
        expect(rewrite).toHaveBeenCalledOnce();
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it.each(["account", "channel"] as const)(
      "blocks a queued private recap after disabling its %s",
      async (disabled) => {
        const { account, prepared } = await preparePrivateRecap();
        const entries = await queueForRecovery(prepared.formatRecap!("Private copy"), {
          to: "123",
          threadId: 89,
        });
        expect(entries).toHaveLength(1);
        account.enabled = disabled !== "channel";
        account.accounts = { default: { enabled: disabled !== "account" } };
        const warn = await drainRecap();
        expect(requests).toEqual([]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Telegram account disabled"));
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it.each(["disable", "replacement", "shutdown", "renewal"] as const)(
      "rechecks a throttled private recap on %s",
      async (change) => {
        const { account, prepared } = await preparePrivateRecap();
        const entries = await queueForRecovery(prepared.formatRecap!("Private copy"), {
          to: "123",
          threadId: 89,
        });
        expect(entries).toHaveLength(1);
        setRuntimeConfigSnapshot(actionCfg);
        onTestFinished(clearRuntimeConfigSnapshot);
        resetTelegramAccountThrottlersForTest();
        const queued: string[] = [];
        getOrCreateAccountThrottler(
          cfg.channels.telegram.botToken,
          () => async (prev, method, payload, signal) => {
            queued.push(method);
            if (change === "shutdown") {
              clearRuntimeConfigSnapshot();
            } else {
              const telegram =
                change === "disable"
                  ? { ...account, enabled: false }
                  : {
                      ...account,
                      botToken: change === "replacement" ? "654321:other" : "123456:renewed",
                    };
              setRuntimeConfigSnapshot({ ...actionCfg, channels: { telegram } });
            }
            return prev(method, payload, signal);
          },
        );
        const warn = await drainRecap();
        expect(queued).toEqual(["sendMessage"]);
        if (change === "renewal") {
          expectMethods("sendMessage");
          expectFields({ chat_id: "123", message_thread_id: 89 });
        } else {
          expect(requests).toEqual([]);
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining("Telegram account disabled or changed"),
          );
        }
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it.each(["renewed", "replacement", "unattributed", "changed endpoint"] as const)(
      "replays a queued Telegram recap with a %s bot identity",
      async (identity) => {
        const { account, prefix, prepared } = await preparePrivateRecap();
        const payload = prepared.formatRecap!("Private copy");
        if (identity === "unattributed") {
          payload.channelData = { telegram: { linkPreview: false } };
        }
        const entries = await queueForRecovery(payload, { to: "123", threadId: 89 });
        expect(entries).toMatchObject([
          { preparedBatch: { entries: [{ payload: { channelData: payload.channelData } }] } },
        ]);
        const data = "preparedBatch.entries.0.payload.channelData.telegram.";
        if (identity === "unattributed") {
          expect(entries[0]).not.toHaveProperty(data + "expectedBotUserId");
          expect(entries[0]).not.toHaveProperty(data + "expectedApiEndpointId");
          restorePreBindingBatch(entries[0]?.id);
        } else {
          expect(entries[0]).toHaveProperty(data + "expectedBotUserId", 123456);
          expect(entries[0]).toHaveProperty(
            data + "expectedApiEndpointId",
            createHash("sha256").update(prefix).digest("hex").slice(0, 32),
          );
        }
        if (identity === "changed endpoint") {
          account.apiRoot = prefix + "test";
        } else {
          account.botToken = identity === "renewed" ? "123456:renewed" : "654321:replacement";
          account.apiRoot = prefix;
        }
        const warn = await drainRecap();
        if (identity === "replacement" || identity === "changed endpoint") {
          const message =
            identity === "replacement"
              ? "Telegram bot changed"
              : "Telegram Bot API endpoint changed";
          expect(warn).toHaveBeenCalledWith(expect.stringContaining(message));
          expect(requests).toEqual([]);
        } else {
          expectMethods("sendMessage");
          expectFields({ chat_id: "123", message_thread_id: 89 });
          expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
        }
      },
    );

    it("protects a fresh private delivery even without a payload binding", async () => {
      const { account, prepared } = await preparePrivateRecap();
      const payload = prepared.formatRecap!("Private copy");
      payload.channelData = { telegram: { linkPreview: false } };
      const entries = await queueForRecovery(payload, { to: "123", threadId: 89 });
      expect(entries[0]).toHaveProperty("preparedBatch.deliveryThreadOwnerId");
      expect(entries[0]).not.toHaveProperty("preparedBatch.threadOwnerId");
      expect(entries[0]).not.toHaveProperty(
        "preparedBatch.entries.0.payload.channelData.telegram.expectedBotUserId",
      );
      account.botToken = "654321:replacement";
      const warn = await drainRecap();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Telegram bot changed"));
      expect(requests).toEqual([]);
      expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
    });

    function restorePreBindingBatch(id: unknown, noticeId?: string) {
      assert(typeof id === "string");
      const { db } = openOpenClawStateDatabase();
      const result = db
        .prepare(
          `UPDATE delivery_queue_entries
          SET id = coalesce(?, id),
              entry_json = json_remove(CASE WHEN ? IS NULL THEN entry_json
                ELSE json_set(entry_json, '$.id', ?, '$.completionRetention', 'permanent') END,
              '$.preparedBatch.deliveryBindingsApplied',
              '$.preparedBatch.deliveryThreadOwnerId')
          WHERE id = ? AND status = 'pending'`,
        )
        .run(noticeId ?? null, noticeId ?? null, noticeId ?? null, id);
      expect(result.changes).toBe(1);
      const saved = readQueuedDeliveryEntriesForTest(state.stateDir)[0];
      expect(saved).not.toHaveProperty("preparedBatch.deliveryBindingsApplied");
      expect(saved).not.toHaveProperty("preparedBatch.deliveryThreadOwnerId");
    }

    it.each([
      { kind: "restart", to: "-1001:topic:89", threadId: undefined },
      { kind: "update", to: "123", threadId: "89" },
    ])(
      "stops an unowned $kind notice before contacting a Telegram topic",
      async ({ kind, to, threadId }) => {
        const key = "agent:main:main";
        const entries = await queueForRecovery(
          { text: "Saved result" },
          { to, threadId, session: { key, agentId: "main" } },
        );
        const noticeId =
          kind === "restart"
            ? "restart-sentinel-notice:" + key + ":123"
            : "update-run-finished:3aebec39-23f4-4a99-b77e-e53b8d5c4fdb";
        restorePreBindingBatch(entries[0]?.id, noticeId);
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toMatchObject([
          {
            id: noticeId,
            completionRetention: "permanent",
            session: { key },
          },
        ]);
        const warn = await drainRecap();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("has no saved thread owner"));
        expect(requests).toEqual([]);
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it("recovers an older plain SDK reply with a hook footer on a forum fork", async () => {
      const registry = telegramRegistry();
      const footer = vi.fn(({ payload }: { payload: { text?: string } }) => {
        assert(payload.text === "Release notes");
        return { payload: { text: payload.text + "\nSent from the bot" } };
      });
      addTestHook({
        registry,
        pluginId: "footer",
        hookName: "reply_payload_sending",
        handler: footer,
      });
      initializeGlobalHookRunner(registry);
      const entries = await queueForRecovery(
        { text: "Release notes" },
        {
          to: "-1001:topic:89",
          threadId: "89",
          session: {
            key: "agent:main:fork:3aebec39-23f4-4a99-b77e-e53b8d5c4fdb",
            agentId: "main",
            conversationType: "group",
            conversationKind: "group",
          },
        },
      );
      expect(entries).toMatchObject([{ preparedBatch: { entries: [{ replyHookChanged: true }] } }]);
      expect(entries[0]).not.toHaveProperty("retryAmbiguousFinalText");
      restorePreBindingBatch(entries[0]?.id);
      await drainRecap();
      expectMethods("sendMessage");
      expectFields({
        chat_id: "-1001",
        message_thread_id: 89,
        text: "Release notes\nSent from the bot",
      });
      expect(footer).toHaveBeenCalledOnce();
      expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
    });

    it.each([
      { kind: "old recap", blocked: true },
      { kind: "footer", hook: "footer", blocked: true },
      { kind: "rewritten", hook: "replace", blocked: true },
      { kind: "reply stripped header", hook: "strip", blocked: true },
      { kind: "reply with channel data", hook: "data", blocked: true },
      { kind: "message stripped header", hook: "trim", blocked: true },
      { kind: "ordinary reply" },
      { kind: "scheduled rewrite", hook: "strip", scheduled: true },
      { kind: "scheduled footer", hook: "footer", scheduled: true },
      { kind: "other session" },
      { kind: "inbound footer", hook: "footer", requester: { requesterAccountId: "default" } },
      { kind: "routed rewrite", hook: "replace", requester: { requesterSenderId: "42" } },
      { kind: "current quote", hook: "footer", current: true },
      { kind: "current rewrite", hook: "replace", current: true },
      { kind: "current recap", current: true },
    ])(
      "checks a saved forum fork before Telegram recovery ($kind)",
      async ({ kind, hook, blocked, requester, current, scheduled }) => {
        const account = actionCfg.channels!.telegram!;
        const prefix = new URL(account.apiRoot!.replace(/\/+$/u, "") + "/").href;
        const key =
          kind === "other session"
            ? "agent:main:telegram:group:-1001:topic:89"
            : "agent:main:fork:3aebec39-23f4-4a99-b77e-e53b8d5c4fdb";
        const recap =
          "[bot] ````\nForked from the original thread. Earlier context is copied; new messages stay here.\n\nRecent messages:\nUser: copied ```\n````";
        const payload = {
          text: kind === "ordinary reply" ? recap + "\nA reply about the recap." : recap,
          channelData: {
            telegram: {
              linkPreview: false,
              ...(kind === "current recap"
                ? {
                    expectedApiEndpointId: createHash("sha256")
                      .update(prefix)
                      .digest("hex")
                      .slice(0, 32),
                  }
                : {}),
            },
          },
        };
        const messageHook = hook === "footer" || hook === "trim";
        const replyHook = hook === "replace" || hook === "strip" || hook === "data";
        const stripped = "User: copied";
        const edited = hook === "strip" ? stripped : recap + "\nEdited";
        const replacement = hook === "data" ? { ...payload, text: stripped } : { text: edited };
        const message = hook === "trim" ? stripped : recap + "\nSent from the bot";
        if (hook) {
          const registry = telegramRegistry();
          if (messageHook) {
            addTestHook({
              registry,
              pluginId: "footer",
              hookName: "message_sending",
              handler: (event: { content: string }) => ({
                content: hook === "trim" ? stripped : event.content + "\nSent from the bot",
              }),
            });
          } else {
            addTestHook({
              registry,
              pluginId: "replace",
              hookName: "reply_payload_sending",
              handler: () => ({ payload: replacement }),
            });
          }
          initializeGlobalHookRunner(registry);
        }
        const entries = await queueForRecovery(payload, {
          // Released /fork used the routed final reply path.
          retryAmbiguousFinalText: true,
          to: "-1001:topic:89",
          threadId: "89",
          session: {
            key,
            agentId: "main",
            ...(scheduled
              ? {}
              : ({ conversationType: "group", conversationKind: "group" } as const)),
            ...requester,
          },
        });
        expect(entries).toMatchObject([
          {
            session: { key, ...requester },
            preparedBatch: {
              entries: [
                {
                  messageHookChanged: messageHook,
                  replyHookChanged: replyHook,
                  payload: messageHook
                    ? { ...payload, text: message }
                    : replyHook
                      ? replacement
                      : payload,
                },
              ],
            },
          },
        ]);
        if (replyHook && hook !== "data") {
          expect(entries[0]).toHaveProperty("retryAmbiguousFinalText", true);
        } else {
          expect(entries[0]).not.toHaveProperty("retryAmbiguousFinalText");
        }
        if (scheduled) {
          expect(entries[0]?.session).not.toHaveProperty("conversationType");
          expect(entries[0]?.session).not.toHaveProperty("conversationKind");
        }
        if (!current) {
          restorePreBindingBatch(entries[0]?.id);
        }
        if (blocked) {
          account.apiRoot = prefix + "test";
        }
        const warn = await drainRecap();
        if (blocked) {
          expect(warn).toHaveBeenCalledWith(expect.stringContaining("no saved Bot API endpoint"));
          expect(requests).toEqual([]);
        } else {
          expectMethods("sendMessage");
          expectFields({ chat_id: "-1001", message_thread_id: 89 });
          if (current && hook) {
            expect(entries[0]).toHaveProperty("preparedBatch.deliveryBindingsApplied", true);
          }
        }
        expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
      },
    );

    it.each([undefined, "caller"] as const)(
      "leaves exactly one retry owner after a proven pre-dispatch failure (%s)",
      async (deliveryRetryOwner) => {
        let committed = false;
        await expect(
          action(
            "send",
            { to: "123", message: "must retry once" },
            {
              deliveryRetryOwner,
              onPlatformSendDispatch: async () => {
                committed = readQueuedDeliveryEntriesForTest(state.stateDir).length === 1;
                throw new PlatformMessageNotDispatchedError("authority revoked before dispatch", {
                  cause: new Error("temporary handoff unavailable"),
                  retryable: true,
                });
              },
            },
          ),
        ).rejects.toThrow("authority revoked before dispatch");
        expect(committed).toBe(true);
        expect(requests).toEqual([]);
        const entries = readQueuedDeliveryEntriesForTest(state.stateDir);
        if (deliveryRetryOwner === "caller") {
          expect(entries).toEqual([]);
        } else {
          expect(entries).toMatchObject([
            {
              retryCount: 1,
              lastError: expect.stringContaining("authority revoked before dispatch"),
            },
          ]);
        }
      },
    );

    it("returns bounded cancellation rather than fake delivery or hook diagnostics", async () => {
      const registry = telegramRegistry();
      const cancel = () => ({ cancel: true, cancelReason: "private-hook-diagnostics" });
      addTestHook({ registry, pluginId: "cancel", hookName: "message_sending", handler: cancel });
      initializeGlobalHookRunner(registry);
      const result = await action("send", { to: "123", message: "cancel me" });
      expect(result.details).toEqual({
        status: "suppressed",
        reason: "cancelled_by_message_sending_hook",
      });
      expect(JSON.stringify(result)).not.toContain("private-hook-diagnostics");
      expect(requests).toEqual([]);
      expect(readQueuedDeliveryEntriesForTest(state.stateDir)).toEqual([]);
    });

    it("preserves exact callback values with a visible degradation result", async () => {
      const result = await send({
        to: "tg:123",
        message: "Quarterly results",
        effect: effectId,
        presentation: {
          blocks: [
            { type: "text", text: "Do not duplicate this block" },
            ...buttonPresentation({ label: "Deploy", value: "env|prod" }, droppedButton()).blocks,
          ],
        },
      });
      const text = String(requests[0]!.fields.text);
      for (const content of ["Quarterly results", "Copy manually"]) {
        expect(text).toContain(content);
      }
      expect(text).not.toContain("Do not duplicate this block");
      expect(requestFields().message_effect_id).toBe(effectId);
      expect(requests[0]!.fields.reply_markup).toEqual(
        replyMarkup({ text: "Deploy", callback_data: "env|prod" }),
      );
      expect(result.details).toMatchObject({
        ok: true,
        degradedDelivery: {
          droppedControls: 1,
          fallback: "text",
          reasons: ["callback_data_too_long"],
        },
      });
    });

    it("keeps degraded locations standalone and makes unencodable edits recoverable", async () => {
      const dropped = buttonPresentation(droppedButton());
      await send({
        location: { ...location, name: " Eiffel Tower ", address: " Champ de Mars " },
        presentation: dropped,
      });
      expectMethods("sendMessage", "sendVenue");
      expect(requests[0]!.fields.text).toContain("Copy manually");
      expectFields({ title: "Eiffel Tower", address: "Champ de Mars" }, 1);
      const rejected = await action("edit", { chatId: "123", messageId: 1, presentation: dropped });
      expect(rejected.details).toMatchObject({
        ok: false,
        degradedDelivery: { fallback: "not_delivered" },
      });
      expect(requests).toHaveLength(2);
      const edited = await action("edit", {
        chatId: "123",
        messageId: 1,
        presentation: buttonPresentation(
          { label: "Open", value: "env|prod" },
          ...dropped.blocks[0]!.buttons,
        ),
      });
      expectMethods("sendMessage", "sendVenue", "editMessageReplyMarkup");
      expect(requestFields(2)).toEqual({
        chat_id: "123",
        message_id: 1,
        reply_markup: replyMarkup({ text: "Open", callback_data: "env|prod" }),
      });
      expect(edited.details).toMatchObject({
        ok: true,
        degradedDelivery: { fallback: "not_delivered" },
      });
    });

    it.each([false, true])(
      "never makes disabled presentation buttons clickable on action send, edit, and payload send (rich=%s)",
      async (richMessages) => {
        actionCfg.channels!.telegram!.richMessages = richMessages;
        const staging = { label: "✓ Staging", value: "env|staging", disabled: true };
        const presentation = buttonPresentation(
          { label: "Deploy", value: "env|prod", disabled: false },
          staging,
        );
        await send({ message: "Choose", presentation });
        await action("edit", { chatId: "123", messageId: 1, presentation });
        const inertEdit = await action("edit", {
          chatId: "123",
          messageId: 1,
          presentation: buttonPresentation(staging),
        });
        await sendPayload({ text: "Choose", presentation }, { cfg: actionCfg });
        expect(inertEdit.details).toMatchObject({ ok: true });
        expect(asNullableRecord(inertEdit.details)?.degradedDelivery).toEqual(
          richMessages
            ? undefined
            : expect.objectContaining({
                fallback: "not_delivered",
                reasons: ["disabled_unsupported"],
              }),
        );
        const deploy = { text: "Deploy", callback_data: "env|prod" };
        const inert: Array<Record<string, unknown>> = richMessages
          ? [{ text: "✓ Staging", disabled: {} }]
          : [];
        const sendMethod = richMessages ? "sendRichMessage" : "sendMessage";
        expect(
          requests.map(({ method, fields }) => ({
            method,
            reply_markup: fields.reply_markup,
            labelInText: JSON.stringify(fields.text ?? fields.rich_message ?? null).includes(
              "Staging",
            ),
          })),
        ).toEqual([
          {
            method: sendMethod,
            reply_markup: replyMarkup(deploy, ...inert),
            labelInText: !richMessages,
          },
          {
            method: "editMessageReplyMarkup",
            reply_markup: replyMarkup(deploy, ...inert),
            labelInText: false,
          },
          {
            method: "editMessageReplyMarkup",
            reply_markup: { inline_keyboard: richMessages ? [inert] : [] },
            labelInText: false,
          },
          {
            method: sendMethod,
            reply_markup: replyMarkup(deploy, ...inert),
            labelInText: !richMessages,
          },
        ]);
        expect(JSON.stringify(requests)).not.toContain("env|staging");
      },
    );

    it("uploads all action attachment aliases instead of echoing their paths", async () => {
      const firstBytes = await fs.readFile(photoPath);
      const secondBytes = Buffer.concat([firstBytes, Buffer.from("second-attachment")]);
      const secondPath = path.join(state.stateDir, "second.png");
      await fs.writeFile(secondPath, secondBytes);
      await send(
        { message: "album", attachments: [{ path: photoPath }, { filePath: secondPath }] },
        { mediaLocalRoots: [mediaDir, state.stateDir] },
      );
      expectMethods("sendMediaGroup");
      const fields = requests[0]!.fields;
      const media = JSON.parse(String(fields.media)) as Array<{ media: string }>;
      const uploads = await Promise.all(
        media.map((part) => uploadBytes({ ...fields, part: part.media }, "part")),
      );
      expect(uploads).toEqual([firstBytes, secondBytes]);
    });

    it("sends a real video note while rejecting photos and forced documents", async () => {
      const notePath = path.join(state.stateDir, "note.mp4");
      const video = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
      await fs.writeFile(notePath, video);
      const options = { mediaLocalRoots: [state.stateDir, mediaDir] };
      for (const params of [{ mediaUrl: photoPath }, { mediaUrl: notePath, forceDocument: true }]) {
        await expect(send({ asVideoNote: true, ...params }, options)).rejects.toThrow(
          "Telegram video notes require video media.",
        );
      }
      expect(requests).toEqual([]);
      await send({ mediaUrl: notePath, asVideoNote: true }, options);
      expectMethods("sendVideoNote");
      expect(await uploadBytes(requestFields(), "video_note")).toEqual(video);
    });

    it.each(["poll", "sticker"] as const)(
      "accepts external %s aliases on the requested topic",
      async (kind) => {
        actionCfg.channels!.telegram!.actions = { sticker: true };
        actionCfg.channels!.telegram!.groupPolicy = "disabled";
        let delivered = 0;
        const end = telegramInboundEventDelivery.begin(
          "action-session",
          {
            outboundTo: "-1001:topic:77",
            markInboundEventDelivered: () => {
              delivered += 1;
            },
          },
          { inboundEventKind: "room_event" },
        );
        try {
          const poll = kind === "poll";
          const result = await action(
            kind,
            poll
              ? {
                  to: "-1001",
                  pollQuestion: "Ready?",
                  pollOption: ["Yes", "No"],
                  pollMulti: "true",
                  pollPublic: "true",
                  pollDurationSeconds: 60,
                  replyTo: 55,
                  threadId: 77,
                  silent: "true",
                }
              : {
                  target: "-1001",
                  stickerId: ["sticker"],
                  replyToMessageId: null,
                  replyTo: 9,
                  messageThreadId: null,
                  threadId: 77,
                },
            { sessionKey: "action-session", inboundEventKind: "room_event" },
          );
          expect(delivered).toBe(1);
          expectMethods(poll ? "sendPoll" : "sendSticker");
          expect(requests[0]!.fields).toMatchObject(
            poll
              ? {
                  question: "Ready?",
                  is_anonymous: false,
                  allows_multiple_answers: true,
                  open_period: 60,
                  reply_to_message_id: 55,
                  message_thread_id: 77,
                  disable_notification: true,
                }
              : { sticker: "sticker", reply_to_message_id: 9, message_thread_id: 77 },
          );
          if (poll) {
            expect(result.details).toMatchObject({
              pollAnswerRouting: "unavailable",
              warning: expect.stringMatching(/inbound messages are disabled/),
            });
          }
        } finally {
          end();
        }
      },
    );

    it("persists forum names from real topic responses in the routed account store", async () => {
      actionCfg.agents = { ownership: "explicit", entries: { main: {}, ops: {} } };
      actionCfg.bindings = [{ agentId: "ops", match: { channel: "telegram", accountId: "work" } }];
      actionCfg.channels!.telegram!.accounts = { work: { botToken: "654321:topic-owner" } };
      actionCfg.channels!.telegram!.actions = { createForumTopic: true, editForumTopic: true };
      fixture.responseFor = (method) =>
        method === "createForumTopic"
          ? { message_thread_id: 99, name: "Primary", icon_color: 7322096 }
          : undefined;
      const topic = (name: "topic-create" | "topic-edit", params: Record<string, unknown>) =>
        action(name, { chatId: "-1001", ...params }, { accountId: "work" });
      await topic("topic-create", { name: "Primary", threadName: "Alias" });
      await topic("topic-edit", { threadId: 99, threadName: "Renamed" });
      rejections.push("Bad Request: TOPIC_NOT_MODIFIED");
      await expect(
        topic("topic-edit", { threadId: 99, threadName: "Renamed" }),
      ).resolves.toMatchObject({
        details: { ok: true, chatId: "-1001", messageThreadId: 99, name: "Renamed" },
      });
      await topic("topic-edit", { threadId: 99, iconCustomEmojiId: "5231419410191111111" });
      const scope = (ownerAgentId: string, accountId = "work") =>
        resolveTelegramTopicNameCacheScope({ cfg: actionCfg, accountId, ownerAgentId });
      const opsStore = scope("ops");
      await expect(getTopicMetadata("-1001", 99, opsStore)).resolves.toMatchObject({
        name: "Renamed",
        iconCustomEmojiId: "5231419410191111111",
      });
      await topic("topic-edit", { threadId: 99, iconCustomEmojiId: "" });
      expectMethods(
        "createForumTopic",
        "editForumTopic",
        "editForumTopic",
        "editForumTopic",
        "editForumTopic",
      );
      expect(requests[0]!.fields.name).toBe("Primary");
      expectFields({ message_thread_id: 99, icon_custom_emoji_id: "5231419410191111111" }, 3);
      expectFields({ message_thread_id: 99, icon_custom_emoji_id: "" }, 4);
      resetTelegramTopicNameCacheForTest();
      const mainStore = scope("main");
      const reopened = await getTopicMetadata("-1001", 99, opsStore);
      expect(reopened).toMatchObject({ name: "Renamed", iconColor: 7322096 });
      expect(reopened).not.toHaveProperty("iconCustomEmojiId");
      await expect(getTopicMetadata("-1001", 99, mainStore)).resolves.toBeUndefined();
      expect((await getTopicMetadata("-1001", 99, scope("ops", "default")))?.name).toBeUndefined();
    });
  });
});
