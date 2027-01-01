import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import * as configMutation from "openclaw/plugin-sdk/config-mutation";
import {
  registerSessionBindingAdapter,
  unregisterSessionBindingAdapter,
  type SessionBindingAdapter,
} from "openclaw/plugin-sdk/conversation-runtime";
import * as cronStore from "openclaw/plugin-sdk/cron-store-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  resetGlobalHookRunner,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { sendTextMediaPayload } from "openclaw/plugin-sdk/reply-payload";
import {
  getSessionEntryAsync,
  recordSessionMetaFromInbound,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { withOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getOrCreateAccountThrottler } from "./account-throttler.js";
import { apiThrottler } from "./bot.runtime.js";
import { telegramPlugin } from "./channel.js";
import { telegramOutbound } from "./outbound-adapter.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { getTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import { sendLogger } from "./send-context.js";
import {
  controlForumTopicTelegram,
  createForumTopicTelegram,
  deleteMessageTelegram,
  editForumTopicTelegram,
  editMessageReplyMarkupTelegram,
  editMessageTelegram,
  pinMessageTelegram,
  reactMessageTelegram,
  renameForumTopicTelegram,
  resetTelegramClientOptionsCacheForTests,
  sendLocationTelegram,
  sendMessageTelegram,
  sendPollTelegram,
  sendStickerTelegram,
  sendTypingTelegram,
  unpinMessageTelegram,
} from "./send.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import { prepareTelegramThreadListing } from "./thread-directory.js";
import {
  getTopicMetadata,
  observeTelegramTopic,
  resolveTelegramTopicNameCacheScope,
  updateTopicMetadata,
} from "./topic-name-cache.js";

function withTopicStore(run: (state: OpenClawTestState) => Promise<void>) {
  return withOpenClawTestState({ prefix: "telegram-topic-rename-" }, async (state) => {
    setTelegramPluginStateRuntimeForTests();
    resetTelegramTopicNameCacheForTest();
    try {
      await run(state);
    } finally {
      resetTelegramTopicNameCacheForTest();
      clearTelegramRuntimeForTest();
      // withOpenClawTestState drains session work before closing its own database.
      resetPluginStateStoreForTests({ closeDatabase: false });
    }
  });
}

describe("Telegram physical send acceptance over HTTP", () => {
  const fixture = useTelegramHttpFixture();
  const { cfg, requests, events, rejections, buttons, sendThrough, pinThroughAdapter } = fixture;
  const recordDispatch = async () => {
    events.push("dispatch");
  };
  const configForToken = (botToken: string) => ({
    channels: { telegram: { ...cfg.channels.telegram, botToken } },
  });
  let bot: typeof fixture.bot;
  let mediaDir: string;
  let photoPath: string;
  beforeEach(() => {
    ({ bot, mediaDir, photoPath } = fixture);
  });
  afterEach(() => vi.restoreAllMocks());

  it("preserves literal code spacing in captions sent over HTTP", async () => {
    await sendMessageTelegram("123", "````\n```\n• literal bullet\n3. literal number\n````", {
      cfg,
      api: bot.api,
      mediaUrl: photoPath,
      mediaLocalRoots: [mediaDir],
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("sendPhoto");
    expect(requests[0]?.fields.parse_mode).toBe("HTML");
    expect(requests[0]?.fields.caption).toBe(
      "<pre><code>```\n• literal bullet\n3. literal number\n</code></pre>",
    );
  });

  it.each(["active", "closed", "aborted"])(
    "checks %s send authority after the real account queue drains",
    async (state) => {
      const token = `123456:telegram-queue-${state}`;
      getOrCreateAccountThrottler(token, () =>
        apiThrottler({ global: { maxConcurrent: 1 }, out: { maxConcurrent: 1 } }),
      );
      const queuedCfg = configForToken(token);
      const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
      fixture.requestHold = held;
      const blocker = sendMessageTelegram("123", "queue blocker", { cfg: queuedCfg });
      await held.arrived.promise;
      const checkedBeforeQueue = createDeferred<void>();
      const controller = new AbortController();
      const revoked = new Error("Send authority closed while queued");
      let authorityActive = true;
      const outcome = sendMessageTelegram("123", "queued message", {
        cfg: queuedCfg,
        signal: controller.signal,
        assertPlatformSendAuthorized: () => {
          if (!authorityActive) {
            throw revoked;
          }
          checkedBeforeQueue.resolve();
        },
      }).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      try {
        await checkedBeforeQueue.promise;
        expect(requests.map(({ fields }) => fields.text)).toEqual(["queue blocker"]);
        authorityActive = state !== "closed";
        if (state === "aborted") {
          controller.abort();
        }
        held.release.resolve();
        await blocker;
        if (state === "active") {
          await expect(outcome).resolves.toMatchObject({ result: { messageId: "2" } });
          expect(requests.map(({ fields }) => fields.text)).toEqual([
            "queue blocker",
            "queued message",
          ]);
        } else {
          await expect(outcome).resolves.toMatchObject({
            error: state === "closed" ? revoked : { name: "AbortError" },
          });
          expect(requests.map(({ fields }) => fields.text)).toEqual(["queue blocker"]);
        }
      } finally {
        held.release.resolve();
        await Promise.allSettled([blocker, outcome]);
      }
    },
  );

  it.each(["active", "closed"] as const)(
    "checks %s adopted-message deletion authority at the registered action boundary",
    async (state) => {
      const revoked = new Error("Progress owner retired");
      const action = telegramPlugin.actions?.handleAction?.({
        channel: "telegram",
        action: "delete",
        params: { chatId: "123", messageId: 42 },
        cfg,
        accountId: "default",
        conversationReadOrigin: "direct-operator",
        assertDirectAdapterHandoff: () => {
          if (state === "closed") {
            throw revoked;
          }
        },
      });
      if (state === "closed") {
        await expect(action).rejects.toBe(revoked);
        expect(requests).toEqual([]);
      } else {
        await expect(action).resolves.toMatchObject({ details: { ok: true, deleted: true } });
        expect(requests).toEqual([
          { method: "deleteMessage", fields: { chat_id: "123", message_id: 42 } },
        ]);
      }
    },
  );

  it("fences provider-owned delivery after async dispatch refresh and before HTTP", async () => {
    const authorityRevoked = new Error("delivery authority revoked after dispatch refresh");
    let authorityActive = true;
    const dispatch = async () => {
      await Promise.resolve();
      authorityActive = false;
    };
    const assertPlatformSendAuthorized = () => {
      if (!authorityActive) {
        throw authorityRevoked;
      }
    };

    await expect(
      sendThrough("direct", "answer", dispatch, undefined, false, assertPlatformSendAuthorized),
    ).rejects.toBe(authorityRevoked);
    expect(requests).toHaveLength(0);
  });

  it("fences queued delivery pins without revoking other clients for the same account", async () => {
    const token = "123456:telegram-pin-queue";
    const queued = createDeferred<void>();
    let queuedPins = 0;
    getOrCreateAccountThrottler(token, () => {
      const throttle = apiThrottler({ global: { maxConcurrent: 1 }, out: { maxConcurrent: 1 } });
      return (prev, method, payload, signal) => {
        const pending = throttle(prev, method, payload, signal);
        if (method === "pinChatMessage" && ++queuedPins === 3) {
          queued.resolve();
        }
        return pending;
      };
    });
    const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
    fixture.requestHold = held;
    const revoked = new Error("Pin authority revoked while queued");
    let authorityActive = true;
    let authorizedChecks = 0;
    const blocker = pinThroughAdapter(token, 101);
    const deniedPin = pinThroughAdapter(token, 102, () => {
      if (!authorityActive) {
        throw revoked;
      }
    }).then(
      () => ({ ok: true }),
      (error: unknown) => ({ error }),
    );
    const authorizedPin = pinThroughAdapter(token, 103, () => {
      authorizedChecks += 1;
    });
    try {
      await held.arrived.promise;
      await queued.promise;
      expect(requests.map(({ fields }) => fields.message_id)).toEqual([101]);
      authorityActive = false;
      held.release.resolve();
      await blocker;
      await expect(deniedPin).resolves.toEqual({ error: revoked });
      await authorizedPin;
      expect(authorizedChecks).toBeGreaterThan(0);
      await pinThroughAdapter(token, 104);
      expect(requests.map(({ method, fields }) => [method, fields.message_id])).toEqual([
        ["pinChatMessage", 101],
        ["pinChatMessage", 103],
        ["pinChatMessage", 104],
      ]);
    } finally {
      held.release.resolve();
      await Promise.allSettled([blocker, deniedPin, authorizedPin]);
    }
  });

  it("fences delivery pin retries after the actual Telegram retry_after wait", async () => {
    const token = "123456:telegram-pin-retry";
    const retryResponse = createDeferred<void>();
    getOrCreateAccountThrottler(token, () => {
      const throttle = apiThrottler({ global: { maxConcurrent: 1 }, out: { maxConcurrent: 1 } });
      return async (prev, method, payload, signal) => {
        const response = await throttle(prev, method, payload, signal);
        if (method === "pinChatMessage" && !response.ok && response.error_code === 429) {
          retryResponse.resolve();
        }
        return response;
      };
    });
    rejections.push({
      error_code: 429,
      description: "Too Many Requests: retry after 1",
      parameters: { retry_after: 1 },
    });
    const revoked = new Error("Pin authority revoked during retry delay");
    let authorityActive = true;
    const outcome = pinThroughAdapter(token, 201, () => {
      if (!authorityActive) {
        throw revoked;
      }
    }).then(
      () => ({ ok: true }),
      (error: unknown) => ({ error }),
    );
    try {
      await retryResponse.promise;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(requests.map(({ fields }) => fields.message_id)).toEqual([201]);
      authorityActive = false;
      await expect(outcome).resolves.toEqual({ error: revoked });
      expect(requests.map(({ method, fields }) => [method, fields.message_id])).toEqual([
        ["pinChatMessage", 201],
      ]);
    } finally {
      await outcome;
    }
  });

  it("settles an accepted delivery pin after its authority is revoked", async () => {
    const token = "123456:telegram-pin-accepted";
    const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
    fixture.requestHold = held;
    let authorityActive = true;
    let authorityChecks = 0;
    const outcome = pinThroughAdapter(token, 301, () => {
      authorityChecks += 1;
      if (!authorityActive) {
        throw new Error("Pin authority revoked after acceptance");
      }
    });
    try {
      await held.arrived.promise;
      expect(authorityChecks).toBeGreaterThan(0);
      const checksAtAcceptance = authorityChecks;
      authorityActive = false;
      held.release.resolve();
      await expect(outcome).resolves.toBeUndefined();
      expect(authorityChecks).toBe(checksAtAcceptance);
      expect(requests.map(({ method, fields }) => [method, fields.message_id])).toEqual([
        ["pinChatMessage", 301],
      ]);
    } finally {
      held.release.resolve();
      await Promise.allSettled([outcome]);
    }
  });

  it.each([
    { failure: "misdirected", revoke: true },
    { failure: "connection", revoke: false },
    { failure: "connection", revoke: true },
  ] as const)(
    "checks pin authority through $failure fallback (revoked: $revoke)",
    async ({ failure, revoke }) => {
      resetTelegramClientOptionsCacheForTests();
      const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
      fixture.requestHold = held;
      rejections.push(
        failure === "misdirected"
          ? { error_code: 421, description: "Misdirected Request" }
          : { resetConnection: true },
      );
      const revoked = new Error("Pin authority revoked before transport fallback");
      let current = true;
      const outcome = pinThroughAdapter(`123456:pin-${failure}-${revoke}`, 401, () => {
        if (!current) {
          throw revoked;
        }
      }).then(
        () => ({ ok: true }),
        (error: unknown) => ({ error }),
      );
      try {
        await Promise.race([
          held.arrived.promise,
          outcome.then(() => {
            throw new Error("pin settled before the held fallback response");
          }),
        ]);
        current = !revoke;
        held.release.resolve();
        expect(await outcome).toEqual(revoke ? { error: revoked } : { ok: true });
        expect(requests.map(({ method, fields }) => [method, fields.message_id])).toEqual(
          Array.from({ length: revoke ? 1 : 2 }, () => ["pinChatMessage", 401]),
        );
      } finally {
        held.release.resolve();
        await outcome;
      }
    },
  );

  it.each([
    { entry: "public", rich: false },
    { entry: "public", rich: true },
  ] as const)(
    "preserves $entry callbacks and controls through quote fallback (rich: $rich)",
    async ({ entry, rich }) => {
      rejections.push("Bad Request: quote not found");
      if (!rich) {
        rejections.push("Bad Request: can't parse entities");
      }
      await sendThrough(entry, "answer", recordDispatch, undefined, rich);
      expect(events).toEqual(
        rich
          ? ["dispatch", "http", "dispatch", "http"]
          : ["dispatch", "http", "dispatch", "http", "dispatch", "http"],
      );
      expect(requests).toHaveLength(rich ? 2 : 3);
      expect(requests[0]?.fields.reply_parameters).toMatchObject({ message_id: 7, quote: "quote" });
      if (rich) {
        expect(requests.map(({ method }) => method)).toEqual([
          "sendRichMessage",
          "sendRichMessage",
        ]);
        expect(requests[1]?.fields.reply_parameters).toMatchObject({ message_id: 7 });
        expect(requests[1]?.fields.reply_parameters).not.toHaveProperty("quote");
        expect(requests.map(({ fields }) => fields.reply_markup)).toEqual([
          { inline_keyboard: buttons },
          { inline_keyboard: buttons },
        ]);
      } else {
        expect(requests[1]?.fields.reply_to_message_id).toBe(7);
        expect(requests[2]?.fields.parse_mode).toBeUndefined();
      }
    },
  );

  it("retains accepted IDs when the next direct callback rejects closure", async () => {
    const closure = new PlatformMessageNotDispatchedError("delivery owner closed", {
      cause: new Error("fixture authority closed after the first accepted HTTP request"),
    });
    const observed = await sendThrough("direct", "A".repeat(8000), async () => {
      events.push("dispatch");
      if (requests.length > 0) {
        throw closure;
      }
    }).catch((error: unknown) => error);
    expect(events).toEqual(["dispatch", "http", "dispatch"]);
    expect(requests).toHaveLength(1);
    expect(isChannelPartialDeliveryError(observed)).toBe(true);
    if (!isChannelPartialDeliveryError(observed)) {
      throw observed;
    }
    expect(observed.deliveryResult.messageIds).toEqual(["1"]);
    const causes: Error[] = [];
    for (
      let cause: unknown = observed;
      cause instanceof Error && !causes.includes(cause);
      cause = cause.cause
    ) {
      causes.push(cause);
    }
    expect(causes).toContain(closure);
  });

  it.each(["direct", "public"] as const)(
    "preserves %s media follow-up ordering and keyboard placement",
    async (entry) => {
      await sendThrough(entry, "A".repeat(9000), async () => {}, photoPath);
      expect(requests.map(({ method }) => method)).toEqual([
        "sendPhoto",
        "sendMessage",
        "sendMessage",
        "sendMessage",
      ]);
      expect(requests[0]?.fields.caption).toBeUndefined();
      expect(requests.slice(1).map(({ fields }) => String(fields.text).length)).toEqual([
        4000, 4000, 1000,
      ]);
      expect(requests.flatMap(({ fields }, index) => (fields.reply_markup ? [index] : []))).toEqual(
        [entry === "direct" ? 1 : 3],
      );
    },
  );

  it("delivers later chunks after a rendered-empty first chunk", async () => {
    const empty = "Bad Request: text must be non-empty";
    rejections.push(empty, empty, "");

    await sendThrough("direct", `${"A".repeat(4000)}${"B".repeat(4000)}`, async () => {});

    expect(requests.map(({ fields }) => fields.text)).toEqual(
      ["A", "A", "B"].map((text) => text.repeat(4000)),
    );
    expect(requests.map(({ fields }) => fields.parse_mode)).toEqual(["HTML", undefined, "HTML"]);
  });

  it("preserves accepted media after photo rejection falls back to a document", async () => {
    rejections.push("Bad Request: PHOTO_INVALID_DIMENSIONS");
    const result = await sendThrough("public", "caption", recordDispatch, photoPath);
    expect(requests.map(({ method }) => method)).toEqual(["sendPhoto", "sendDocument"]);
    expect(requests.map(({ fields }) => fields.caption)).toEqual(["caption", "caption"]);
    expect(events).toEqual(["dispatch", "http", "dispatch", "http"]);
    expect(result).toMatchObject({ messageId: "2" });
  });

  it("never resends or continues after an observer throws a recoverable-looking error", async () => {
    const error = new Error("can't parse entities");
    const observedIds: string[] = [];
    let observedError: unknown;
    try {
      await sendMessageTelegram("123", `${"A".repeat(4000)}${"B".repeat(4000)}tail`, {
        cfg,
        api: bot.api,
        textMode: "html",
        onDeliveryResult: (delivery) => {
          observedIds.push(delivery.messageId);
          if (observedIds.length === 2) {
            throw error;
          }
        },
      });
    } catch (caught) {
      observedError = caught;
    }

    expect(
      requests.map(({ method, fields }) => ({
        method,
        textPrefix: String(fields.text).slice(0, 4),
        textLength: String(fields.text).length,
        parseMode: fields.parse_mode,
      })),
    ).toEqual([
      { method: "sendMessage", textPrefix: "AAAA", textLength: 4000, parseMode: "HTML" },
      { method: "sendMessage", textPrefix: "BBBB", textLength: 4000, parseMode: "HTML" },
    ]);
    expect(observedIds).toEqual(["1", "2"]);
    expect(isChannelPartialDeliveryError(observedError)).toBe(true);
    if (!isChannelPartialDeliveryError(observedError)) {
      throw observedError;
    }
    expect(observedError.deliveryResult.messageIds).toEqual(["1", "2"]);
    expect(observedError.deliveryResult.receipt?.platformMessageIds).toEqual(["1", "2"]);
  });

  it.each([
    { required: false, revoke: false, legacy: true },
    { required: true, revoke: true, legacy: false },
  ])(
    "settles registered Telegram delivery and pin (required: $required, revoked: $revoke, legacy: $legacy)",
    async ({ required, revoke, legacy }) => {
      await withOpenClawTestState({ prefix: "telegram-registered-pin-" }, async () => {
        resetTelegramClientOptionsCacheForTests();
        setActivePluginRegistry(
          createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
        );
        const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
        const revoked = new Error("Registered pin owner revoked before retry");
        let current = true;
        const assertCurrent = () => {
          if (!current) {
            throw revoked;
          }
        };
        const pinCfg = configForToken(`123456:registered-pin-${required}-${revoke}`);
        const outcome = legacy
          ? telegramPlugin.actions!.handleAction!({
              channel: "telegram",
              action: "send",
              cfg: pinCfg,
              skipQueue: true,
              params: {
                to: "group:-1001:topic:77",
                message: "registered pin",
                delivery: { pin: { enabled: true, notify: true } },
              },
            })
          : sendDurableMessageBatch({
              cfg: pinCfg,
              channel: "telegram",
              to: "group:-1001:topic:77",
              payloads: [
                {
                  text: "registered pin",
                  delivery: { pin: { enabled: true, required, notify: true } },
                },
              ],
              skipQueue: true,
              assertDirectAdapterHandoff: assertCurrent,
              onDeliveredPayload: () => {
                if (revoke) {
                  fixture.requestHold = held;
                  rejections.push({
                    error_code: 429,
                    description: "Too Many Requests: retry after 1",
                    parameters: { retry_after: 1 },
                  });
                }
              },
            });
        try {
          if (revoke) {
            await Promise.race([
              held.arrived.promise,
              outcome.then(() => {
                throw new Error("delivery settled before pin retry");
              }),
            ]);
            current = false;
            held.release.resolve();
          }
          if (legacy) {
            expect(await outcome).toMatchObject({ details: { ok: true, messageId: "1" } });
          } else {
            expect(await outcome).toMatchObject({
              status: required && revoke ? "partial_failed" : "sent",
              results: [{ channel: "telegram", messageId: "1" }],
              receipt: { primaryPlatformMessageId: "1" },
              ...(required && revoke ? { sentBeforeError: true } : {}),
            });
          }
          expect(requests.map(({ method }) => method)).toEqual(["sendMessage", "pinChatMessage"]);
          expect(requests[0]?.fields).toMatchObject({ chat_id: "-1001", message_thread_id: 77 });
          expect(requests[1]?.fields).toMatchObject({
            chat_id: "-1001",
            message_id: 1,
            disable_notification: false,
          });
        } finally {
          held.release.resolve();
          await outcome;
          resetPluginRuntimeStateForTest();
        }
      });
    },
  );

  it("uses canonical endpoint roots when resolving legacy targets", async () => {
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -100123, type: "supergroup", title: "Resolved" } : undefined;
    await sendMessageTelegram("https://t.me/fixture", "Resolved destination", {
      gatewayClientScopes: ["operator.write"],
      cfg: {
        channels: {
          telegram: {
            botToken: cfg.channels.telegram.botToken,
            apiRoot: cfg.channels.telegram.apiRoot,
          },
        },
      },
    });
    expect(fixture.endpoints).toEqual(
      ["getChat", "sendMessage"].map((method) => `/bot${cfg.channels.telegram.botToken}/${method}`),
    );
    expect(requests.map(({ fields }) => fields.chat_id)).toEqual(["@fixture", "-100123"]);
  });

  function observeTargetWriteback() {
    const read = vi
      .spyOn(configMutation, "readConfigFileSnapshotForWrite")
      .mockRejectedValue(new Error("isolated"));
    const load = vi.spyOn(cronStore, "loadCronStore").mockResolvedValue({ version: 1, jobs: [] });
    return { read, load };
  }

  it("keeps typing transient until a named topic receives a confirmed message", async () => {
    const { read, load } = observeTargetWriteback();
    fixture.responseFor = (method) =>
      method === "getChat"
        ? { id: -100123, type: "supergroup", title: "Resolved" }
        : method === "unpinChatMessage"
          ? true
          : undefined;
    const opts = { cfg, api: bot.api };
    const to = "@fixture:topic:77";
    await sendTypingTelegram(to, opts);
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();

    rejections.push("", "Bad Request: CHAT_WRITE_FORBIDDEN");
    await expect(sendMessageTelegram(to, "refused", opts)).rejects.toThrow("CHAT_WRITE_FORBIDDEN");
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();

    await sendMessageTelegram(to, "accepted", opts);
    expect(read).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    await unpinMessageTelegram("@fixture", undefined, opts);
    expect(read).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    expect(requests.map(({ method }) => method)).toEqual([
      "getChat",
      "sendChatAction",
      "getChat",
      "sendMessage",
      "getChat",
      "sendMessage",
      "getChat",
      "unpinChatMessage",
    ]);
  });

  it.each([
    ["createForumTopic", "refused", /CHAT_WRITE_FORBIDDEN/],
    ["createForumTopic", "response lost", /did not confirm topic creation/],
    ["createForumTopic", "no ID", /did not confirm topic creation/],
    ["createForumTopic", "accepted", undefined],
    ["sendMessage", "refused", /CHAT_WRITE_FORBIDDEN/],
    ["sendMessage", "no ID", /no message_id/],
    ["sendMessage", "other topic", /expected topic 77/],
    ["sendMessage", "multipart", undefined],
    ["sendSticker", "accepted", undefined],
  ] as const)(
    "waits for named target confirmation on %s when %s",
    async (method, outcome, error) => {
      const { read, load } = observeTargetWriteback();
      const beforeResponse: number[] = [];
      fixture.handleRequest = (operation) => {
        if (operation !== "getChat") {
          beforeResponse.push(read.mock.calls.length);
        }
        return false;
      };
      fixture.responseFor = (operation) => {
        if (operation === "getChat") {
          return { id: -100123, type: "supergroup", title: "Resolved" };
        }
        if (outcome === "no ID") {
          return {};
        }
        if (outcome === "other topic") {
          return {
            message_id: 5,
            message_thread_id: 88,
            chat: { id: -100123, type: "supergroup" },
          };
        }
        return operation === "createForumTopic"
          ? { message_thread_id: 77, name: "Planning", icon_color: 7322096 }
          : undefined;
      };
      if (outcome === "refused" || outcome === "response lost") {
        rejections.push(
          "",
          outcome === "refused" ? "Bad Request: CHAT_WRITE_FORBIDDEN" : { resetConnection: true },
        );
      }
      const opts = { cfg, api: bot.api, gatewayClientScopes: ["operator.admin"] };
      const sending =
        method === "createForumTopic"
          ? createForumTopicTelegram("@fixture", "Planning", opts)
          : method === "sendSticker"
            ? sendStickerTelegram("@fixture", "file-id", opts)
            : sendMessageTelegram(
                "@fixture:topic:77",
                outcome === "multipart" ? "x".repeat(5000) : "Hello",
                opts,
              );
      if (error) {
        await expect(sending).rejects.toThrow(error);
      } else {
        await sending;
      }
      const multipart = outcome === "multipart";
      expect(requests.map((request) => request.method)).toEqual([
        "getChat",
        method,
        ...(multipart ? [method] : []),
      ]);
      expect(beforeResponse).toEqual(multipart ? [0, 1] : [0]);
      expect(read).toHaveBeenCalledTimes(error ? 0 : 1);
      expect(load).toHaveBeenCalledTimes(error ? 0 : 1);
    },
  );

  it.each([
    ["thread override", "@fixture:topic:77", -100123, 88, false],
    ["wrong chat", "@fixture:topic:77", -100456, 77, false],
    ["inbox override", "@fixture:topic:77", -100123, 77, true],
    ["inbox override ID", "@fixture:direct-topic:77", -100123, 88, true],
  ] as const)("keeps the named topic after a send with %s", async (_, to, chatId, id, inbox) => {
    const { read, load } = observeTargetWriteback();
    fixture.responseFor = (method) =>
      method === "getChat"
        ? { id: -100123, type: "supergroup" }
        : {
            message_id: 5,
            chat: { id: chatId, type: "supergroup" },
            ...(inbox ? { direct_messages_topic: { topic_id: id } } : { message_thread_id: id }),
          };
    const delivered = await sendMessageTelegram(to, "Builds", {
      cfg,
      api: bot.api,
      ...(inbox ? { directMessagesTopicId: id } : { messageThreadId: id }),
    });
    expect(delivered.chatId).toBe(String(chatId));
    expect(delivered.receipt?.parts[0]?.threadId).toBe(String(id));
    expect(requests.map(({ method }) => method)).toEqual(["getChat", "sendMessage"]);
    expect(requests[1]?.fields).toMatchObject({
      chat_id: "-100123",
      [inbox ? "direct_messages_topic_id" : "message_thread_id"]: id,
    });
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    "createForumTopic",
    "editForumTopic",
    "setMessageReaction",
    "deleteMessage",
    "editMessageText",
  ] as const)(
    "keeps the named topic after %s confirms only the chat or a different topic",
    async (method) => {
      const { read, load } = observeTargetWriteback();
      fixture.responseFor = (operation) => {
        if (operation === "getChat") {
          return { id: -100123, type: "supergroup" };
        }
        if (operation === "createForumTopic") {
          return { message_thread_id: 88, name: "Builds", icon_color: 7322096 };
        }
        if (operation === "editMessageText") {
          return {
            message_id: 321,
            chat: { id: -100123, type: "supergroup" },
            is_topic_message: true,
            message_thread_id: 88,
          };
        }
        return undefined;
      };
      const opts = { cfg, api: bot.api };
      const to = "@fixture:topic:77";
      switch (method) {
        case "createForumTopic":
          await createForumTopicTelegram(to, "Builds", opts);
          break;
        case "editForumTopic":
          await editForumTopicTelegram(to, 88, { ...opts, name: "Builds" });
          break;
        case "setMessageReaction":
          await reactMessageTelegram(to, 321, "👍", opts);
          break;
        case "deleteMessage":
          await deleteMessageTelegram(to, 321, opts);
          break;
        case "editMessageText":
          await editMessageTelegram(to, 321, "Builds", opts);
          break;
      }
      expect(requests.map((request) => request.method)).toEqual(["getChat", method]);
      expect(read).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["create", "createForumTopic", "parent"],
    ["edit", "editForumTopic", "topic"],
    ["close", "closeForumTopic", "topic"],
    ["reopen General", "reopenGeneralForumTopic", "general"],
    ["message deletion", "deleteMessage", "unknown"],
    ["message reaction", "setMessageReaction", "unknown"],
    ["message pin", "pinChatMessage", "unknown"],
    ["message unpin", "unpinChatMessage", "unknown"],
    ["boolean edit", "editMessageText", "unknown"],
    ["forum message", "editMessageText", "topic"],
    ["General message", "editMessageCaption", "general"],
    ["ordinary reply", "editMessageReplyMarkup", "parent"],
    ["implicit forum reply", "sendMessage", "topic"],
    ["implicit General reply", "sendMessage", "general"],
    ["ordinary group reply", "sendMessage", "parent"],
  ] as const)("checks destination evidence for topic %s", async (mode, operation, selected) => {
    await withTopicStore(async (state) => {
      const to = "@fixture";
      const numeric = "-100123";
      await state.writeConfig({
        channels: { telegram: { ...cfg.channels.telegram, defaultTo: to } },
      });
      const path = await cronStore.resolveCronStorePathAsync();
      const job = {
        name: "Builds",
        enabled: true,
        createdAtMs: 1,
        updatedAtMs: 2,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        payload: { kind: "agentTurn", message: "Builds" },
        state: {},
      } as const;
      const delivery = { mode: "announce", channel: "telegram", to } as const;
      await cronStore.saveCronStore(path, {
        version: 1,
        jobs: [
          { ...job, id: "parent", delivery },
          { ...job, id: "general", delivery: { ...delivery, threadId: 1 } },
          { ...job, id: "topic", delivery: { ...delivery, threadId: 77 } },
          { ...job, id: "other", delivery: { ...delivery, threadId: 88 } },
          { ...job, id: "alert", delivery, failureAlert: { threadId: 77 } },
        ],
      });
      fixture.responseFor = (method) => {
        const chat = { id: -100123, type: "supergroup" };
        if (method === "getChat") {
          return chat;
        }
        if (method === "createForumTopic") {
          return { message_thread_id: 77, name: "Builds", icon_color: 7322096 };
        }
        if (
          selected === "unknown" ||
          method === "editForumTopic" ||
          method === "closeForumTopic" ||
          method === "reopenGeneralForumTopic"
        ) {
          return true;
        }
        return {
          message_id: 321,
          chat:
            selected === "parent" || mode === "implicit forum reply"
              ? chat
              : { ...chat, is_forum: true },
          ...(mode === "implicit forum reply" ? { is_topic_message: true } : {}),
          ...(selected === "general" ? {} : { message_thread_id: 77 }),
        };
      };
      const opts = { cfg, api: bot.api, gatewayClientScopes: ["operator.admin"] };
      if (operation === "sendMessage") {
        const sent = await sendMessageTelegram(to, "Builds", { ...opts, replyToMessageId: 456 });
        expect(requests[1]?.fields).toMatchObject({
          reply_to_message_id: 456,
          allow_sending_without_reply: true,
        });
        expect(requests[1]?.fields).not.toHaveProperty("reply_parameters");
        expect(requests[1]?.fields).not.toHaveProperty("message_thread_id");
        expect(sent.receipt?.threadId).toBe(selected === "topic" ? "77" : undefined);
      } else if (operation === "createForumTopic") {
        expect(await createForumTopicTelegram(to, "Builds", opts)).toMatchObject({ topicId: 77 });
      } else if (operation === "editForumTopic") {
        await editForumTopicTelegram(to, 77, { ...opts, name: "Builds" });
      } else if (operation === "closeForumTopic" || operation === "reopenGeneralForumTopic") {
        const close = operation === "closeForumTopic";
        await controlForumTopicTelegram(
          close ? "thread-close" : "thread-reopen",
          { chatId: to, threadId: close ? 77 : 1 },
          opts,
        );
      } else if (operation === "deleteMessage") {
        await deleteMessageTelegram(to, 321, opts);
      } else if (operation === "setMessageReaction") {
        await reactMessageTelegram(to, 321, "👍", opts);
      } else if (operation === "pinChatMessage") {
        await pinMessageTelegram(to, 321, opts);
      } else if (operation === "unpinChatMessage") {
        await unpinMessageTelegram(to, 321, opts);
      } else if (operation === "editMessageReplyMarkup") {
        await editMessageReplyMarkupTelegram(to, 321, [], opts);
      } else {
        await editMessageTelegram(to, 321, "Builds", {
          ...opts,
          editMode: operation === "editMessageCaption" ? "caption" : "text",
        });
      }
      expect(requests.map(({ method }) => method)).toEqual(["getChat", operation]);
      const { snapshot } = await configMutation.readConfigFileSnapshotForWrite();
      const parent = selected === "parent" ? numeric : to;
      expect(snapshot.runtimeConfig.channels?.telegram?.defaultTo).toBe(parent);
      const { jobs } = await cronStore.loadCronStore(path);
      expect(Object.fromEntries(jobs.map((row) => [row.id, row.delivery?.to]))).toEqual({
        parent,
        general: selected === "general" ? numeric : to,
        topic: selected === "topic" ? numeric : to,
        other: to,
        alert: to,
      });
    });
  });

  it("keeps an addressed topic even when creation returns the same ID", async () => {
    const { read, load } = observeTargetWriteback();
    fixture.responseFor = (method) =>
      method === "getChat"
        ? { id: -100123, type: "supergroup" }
        : { message_thread_id: 77, name: "Builds", icon_color: 7322096 };
    expect(
      await createForumTopicTelegram("@fixture:topic:77", "Builds", { cfg, api: bot.api }),
    ).toMatchObject({ topicId: 77 });
    expect(requests.map(({ method }) => method)).toEqual(["getChat", "createForumTopic"]);
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ["embedded", "absent", undefined],
    ["embedded", "disabled", false],
    ["split", "absent", undefined],
    ["split", "disabled", false],
  ] as const)(
    "keeps a %s General alias when the returned forum flag is %s",
    async (address, _, flag) => {
      const { read, load } = observeTargetWriteback();
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -100123, type: "supergroup" }
          : {
              message_id: 5,
              chat: { id: -100123, type: "supergroup", is_forum: flag },
            };
      const split = address === "split";
      const sent = await sendMessageTelegram(split ? "@fixture" : "@fixture:topic:1", "General", {
        cfg,
        api: bot.api,
        ...(split ? { messageThreadId: 1 } : {}),
      });
      expect(requests.map(({ method }) => method)).toEqual(["getChat", "sendMessage"]);
      expect(requests[1]?.fields).not.toHaveProperty("message_thread_id");
      expect(sent.receipt?.parts[0]?.threadId).toBe("1");
      expect(read).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
    },
  );

  it.each(["forum", "topic", "bare"])(
    "saves a confirmed chat for %s without a wire topic ID",
    async (mode) => {
      const { read, load } = observeTargetWriteback();
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -100123, type: "supergroup" }
          : {
              message_id: 5,
              chat: { id: -100123, type: "supergroup", is_forum: mode === "forum" || undefined },
              is_topic_message: mode === "topic" || undefined,
            };
      await sendMessageTelegram(mode === "bare" ? "@fixture" : "@fixture:topic:1", "General", {
        cfg,
        api: bot.api,
      });
      expect(requests.map(({ method }) => method)).toEqual(["getChat", "sendMessage"]);
      expect(requests[1]?.fields).not.toHaveProperty("message_thread_id");
      expect(read).toHaveBeenCalledOnce();
      expect(load).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["private reply", "topic", { message_thread_id: 77 }, false],
    ["private topic", "topic", { message_thread_id: 77, is_topic_message: true }, true],
    [
      "inbox topic",
      "direct-topic",
      { direct_messages_topic: { topic_id: 77 }, message_thread_id: 88 },
      true,
    ],
    ["missing inbox topic", "parent", { message_thread_id: 77 }, false],
  ] as const)(
    "checks the returned %s before saving an edited address",
    async (_, scope, fields, expected) => {
      const { read, load } = observeTargetWriteback();
      const chat =
        scope === "topic"
          ? { id: 123, type: "private" }
          : { id: -100123, type: "supergroup", is_direct_messages: true };
      fixture.responseFor = (method) =>
        method === "getChat" ? chat : { message_id: 321, chat, ...fields };
      await editMessageTelegram(
        scope === "parent" ? "@fixture" : `@fixture:${scope}:77`,
        321,
        "Builds",
        { cfg, api: bot.api },
      );
      expect(requests.map(({ method }) => method)).toEqual(["getChat", "editMessageText"]);
      expect(read).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(load).toHaveBeenCalledTimes(expected ? 1 : 0);
    },
  );

  it("saves matching forum and inbox destinations only in their own namespaces", async () => {
    const { read, load } = observeTargetWriteback();
    fixture.responseFor = (method) => {
      if (method === "getChat") {
        return { id: -100123, type: "supergroup" };
      }
      if (method === "sendMessage") {
        return {
          message_id: 5,
          chat: { id: -100123, type: "supergroup" },
          direct_messages_topic: { topic_id: 77 },
        };
      }
      if (method === "editMessageText") {
        return {
          message_id: 321,
          chat: { id: -100123, type: "supergroup" },
          is_topic_message: true,
          message_thread_id: 77,
        };
      }
      return undefined;
    };
    const opts = { cfg, api: bot.api };
    await editForumTopicTelegram("@fixture:topic:77", 77, { ...opts, name: "Builds" });
    expect(read).toHaveBeenCalledTimes(1);
    await editMessageTelegram("@fixture:topic:77", 321, "Builds", opts);
    expect(read).toHaveBeenCalledTimes(2);
    await sendMessageTelegram("@fixture:direct-topic:77", "Builds", opts);
    expect(read).toHaveBeenCalledTimes(3);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it.each([
    "veto",
    "abort",
    "invalid reaction",
    "forbidden delete",
    "already deleted",
    "deleted",
    "allowed",
  ] as const)("retains a named destination without message placement for %s", async (decision) => {
    const { read, load } = observeTargetWriteback();
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -100123, type: "supergroup", title: "Resolved" } : undefined;
    const controller = new AbortController();
    const refused = new Error("reaction refused");
    const errors = {
      "invalid reaction": "REACTION_INVALID",
      "forbidden delete": "MESSAGE_DELETE_FORBIDDEN",
      "already deleted": "message to delete not found",
    };
    const deleting =
      decision === "forbidden delete" || decision === "already deleted" || decision === "deleted";
    if (
      decision === "invalid reaction" ||
      decision === "forbidden delete" ||
      decision === "already deleted"
    ) {
      rejections.push("", `Bad Request: ${errors[decision]}`);
    }
    const options = {
      cfg,
      api: bot.api,
      signal: controller.signal,
      gatewayClientScopes: ["operator.admin"],
      onPlatformSendDispatch: async () => {
        expect(requests.map(({ method }) => method)).toEqual(["getChat"]);
        if (decision === "veto") {
          throw refused;
        }
        if (decision === "abort") {
          controller.abort(refused);
        }
      },
    };
    const action = deleting
      ? deleteMessageTelegram("@fixture", 321, options)
      : reactMessageTelegram("@fixture", 321, "👍", options);
    const accepted =
      decision === "allowed" || decision === "deleted" || decision === "already deleted";
    if (decision === "veto" || decision === "abort") {
      await expect(action).rejects.toBe(refused);
      expect(requests.map(({ method }) => method)).toEqual(["getChat"]);
    } else {
      await expect(action).resolves.toEqual(
        accepted
          ? { ok: true }
          : {
              ok: false,
              warning: expect.stringContaining(
                deleting ? "MESSAGE_DELETE_FORBIDDEN" : "Reaction unavailable",
              ),
            },
      );
      expect(requests.map(({ method }) => method)).toEqual([
        "getChat",
        deleting ? "deleteMessage" : "setMessageReaction",
      ]);
    }
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    "editMessageText",
    "editMessageCaption",
    "editMessageReplyMarkup",
    "editForumTopic",
    "editGeneralForumTopic",
  ] as const)("retains named targets after an unchanged %s", async (method) => {
    const { read, load } = observeTargetWriteback();
    fixture.responseFor = (operation) =>
      operation === "getChat" ? { id: -100123, type: "supergroup" } : undefined;
    const topic = method === "editForumTopic" || method === "editGeneralForumTopic";
    rejections.push(
      "",
      topic ? "Bad Request: TOPIC_NOT_MODIFIED" : "Bad Request: message is not modified",
    );
    const opts = { cfg, api: bot.api, gatewayClientScopes: ["operator.admin"] };
    const result = topic
      ? await editForumTopicTelegram("@fixture", method === "editGeneralForumTopic" ? 1 : 77, {
          ...opts,
          name: "Builds",
        })
      : method === "editMessageReplyMarkup"
        ? await editMessageReplyMarkupTelegram("@fixture", 321, [], opts)
        : await editMessageTelegram("@fixture", 321, "Builds", {
            ...opts,
            editMode: method === "editMessageCaption" ? "caption" : "text",
          });
    expect(result.ok).toBe(true);
    expect(requests.map((request) => request.method)).toEqual(["getChat", method]);
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it("delivers through an opaque client without assigning it a server for saved aliases", async () => {
    const { read, load } = observeTargetWriteback();
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -100123, type: "supergroup" } : undefined;
    await sendMessageTelegram("@fixture", "Hello", {
      cfg,
      api: {
        getChat: bot.api.getChat.bind(bot.api),
        sendMessage: bot.api.sendMessage.bind(bot.api),
      },
      gatewayClientScopes: ["operator.admin"],
    });

    expect(requests.map((request) => request.method)).toEqual(["getChat", "sendMessage"]);
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it.each([77, 88])(
    "preserves a confirmed target when a receipt observer fails on topic %i",
    async (topic) => {
      const { read, load } = observeTargetWriteback();
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -100123, type: "supergroup" }
          : { message_id: 5, message_thread_id: topic, chat: { id: -100123, type: "supergroup" } };
      const failure = new Error("receipt store unavailable");
      const observed: Array<string | undefined> = [];
      const error = await sendMessageTelegram("@fixture:topic:77", "x".repeat(5000), {
        cfg,
        api: bot.api,
        gatewayClientScopes: ["operator.admin"],
        onDeliveryResult: async (result) => {
          observed.push(result.receipt?.parts[0]?.threadId);
          throw failure;
        },
      }).catch((cause: unknown) => cause);
      expect(isChannelPartialDeliveryError(error)).toBe(true);
      if (!isChannelPartialDeliveryError(error)) {
        throw error;
      }
      expect(error).toMatchObject({ message: failure.message });
      expect(error.deliveryResult.messageIds).toEqual(["5"]);
      expect(error.deliveryResult.receipt?.parts[0]?.threadId).toBe(String(topic));
      expect(observed).toEqual([String(topic)]);
      expect(requests.map((request) => request.method)).toEqual(["getChat", "sendMessage"]);
      expect(read).toHaveBeenCalledTimes(topic === 77 ? 1 : 0);
      expect(load).toHaveBeenCalledTimes(topic === 77 ? 1 : 0);
    },
  );

  it("resolves topic-qualified mutations to the base chat while preserving reaction variants", async () => {
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -100123, type: "supergroup", title: "Resolved" } : undefined;
    const opts = { cfg, api: bot.api, gatewayClientScopes: ["operator.write"] };
    await reactMessageTelegram("@fixture:topic:77", 321, "❤️‍🔥", opts);
    await reactMessageTelegram("telegram:group:-100123:topic:77", 321, "5231419410191111111", opts);
    await reactMessageTelegram("-100123:topic:77", 321, "❤️", { ...opts, remove: true });
    await pinMessageTelegram("-100123:topic:77", 321, opts);
    await unpinMessageTelegram("-100123:topic:77", undefined, opts);
    await deleteMessageTelegram("-100123:topic:77", 321, opts);
    expect(requests).toEqual([
      { method: "getChat", fields: { chat_id: "@fixture" } },
      {
        method: "setMessageReaction",
        fields: {
          chat_id: "-100123",
          message_id: 321,
          reaction: [{ type: "emoji", emoji: "❤‍🔥" }],
        },
      },
      {
        method: "setMessageReaction",
        fields: {
          chat_id: "-100123",
          message_id: 321,
          reaction: [{ type: "custom_emoji", custom_emoji_id: "5231419410191111111" }],
        },
      },
      {
        method: "setMessageReaction",
        fields: { chat_id: "-100123", message_id: 321, reaction: [] },
      },
      {
        method: "pinChatMessage",
        fields: { chat_id: "-100123", message_id: 321, disable_notification: true },
      },
      { method: "unpinChatMessage", fields: { chat_id: "-100123" } },
      { method: "deleteMessage", fields: { chat_id: "-100123", message_id: 321 } },
    ]);
  });

  it("reports a benign MESSAGE_DELETE_FORBIDDEN refusal without retrying", async () => {
    rejections.push("Bad Request: MESSAGE_DELETE_FORBIDDEN");
    const deleting = deleteMessageTelegram("123", 321, { cfg, api: bot.api });
    await expect(deleting).resolves.toMatchObject({
      ok: false,
      warning: expect.stringContaining("MESSAGE_DELETE_FORBIDDEN"),
    });
    expect(requests.map(({ method }) => method)).toEqual(["deleteMessage"]);
  });

  it("preserves captured forum-topic authority after awaited target preparation", async () => {
    const { read, load } = observeTargetWriteback();
    let platformCurrent = true;
    const options = {
      gatewayClientScopes: ["operator.admin"],
      cfg,
      api: bot.api,
      assertPlatformSendAuthorized: () => {
        if (!platformCurrent) {
          throw new Error("Platform request authority revoked");
        }
      },
    };
    fixture.responseFor = (method) => {
      if (method !== "getChat") {
        return undefined;
      }
      platformCurrent = false;
      options.assertPlatformSendAuthorized = () => {};
      return { id: -100123, type: "supergroup", title: "Resolved" };
    };
    await expect(
      createForumTopicTelegram("@platformbound", "Bound topic", options),
    ).rejects.toThrow("Platform request authority revoked");
    expect(requests).toEqual([{ method: "getChat", fields: { chat_id: "@platformbound" } }]);
    expect(read).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it("matches private topic titles before editing a shared account session", async () => {
    await withTopicStore(async () => {
      const scope = {
        storePath: resolveStorePath(undefined, { agentId: "main" }),
        sessionKey: "agent:main:main:thread:123:77",
      };
      const shared = {
        ...cfg,
        session: { dmScope: "main" as const },
        bindings: ["alerts", "work"].map((accountId) => ({
          agentId: "main",
          match: { channel: "telegram", accountId },
        })),
        channels: { telegram: { ...cfg.channels.telegram, accounts: { alerts: {}, work: {} } } },
      };
      const before = await recordSessionMetaFromInbound({
        ...scope,
        ctx: {
          Provider: "telegram",
          ChatType: "direct",
          From: "telegram:direct:123",
          To: "telegram:123",
          AccountId: "alerts",
          MessageThreadId: 77,
          ThreadLabel: "Notifications",
          ThreadLabelSource: "explicit",
        },
      });
      expect(before?.topicName).toBe("Notifications");
      const rename = (accountId: string, name: string) =>
        editForumTopicTelegram("123", 77, { cfg: shared, api: bot.api, accountId, name });
      expect((await rename("work", "Planning")).warning).toBeUndefined();
      expect(await getSessionEntryAsync(scope)).toEqual(before);
      const route = { channel: "telegram", accountId: "work", peerId: "123", threadId: "77" };
      const foreign = await getSessionEntryAsync({ ...scope, threadTitleFor: route });
      expect(foreign?.topicName).toBeUndefined();
      expect(foreign?.topicNameSource).toBeUndefined();
      expect((await rename("alerts", "On call")).warning).toBeUndefined();
      for (const address of [
        { target: "123", threadId: 77 },
        { target: "telegram:123:topic:77" },
      ]) {
        const outbound = await telegramPlugin.messaging!.resolveOutboundSessionRoute!({
          cfg: shared,
          agentId: "main",
          accountId: "alerts",
          ...address,
        });
        expect(outbound?.to).toBe("telegram:123:topic:77");
        expect(outbound?.peer.id).toBe("123");
        expect(outbound?.threadId).toBe(77);
        const entry = await getSessionEntryAsync({
          ...scope,
          threadTitleFor: {
            channel: "telegram",
            accountId: "alerts",
            peerId: outbound!.peer.id,
            threadId: outbound!.threadId!,
          },
        });
        expect(entry).toMatchObject({
          topicName: "On call",
          delivery: before?.delivery,
          updatedAt: before?.updatedAt,
        });
      }
      expect(requests.map((request) => request.method)).toEqual([
        "editForumTopic",
        "editForumTopic",
      ]);
    });
  });

  it("keeps the accepted name discoverable after local persistence fails", async () => {
    await withTopicStore(async () => {
      const input = {
        cfg,
        agentId: "main",
        accountId: "default",
        parent: "123",
        inputError: Error,
        assertCurrent: () => {},
      };
      const scope = resolveTelegramTopicNameCacheScope(input);
      const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
      await updateTopicMetadata(input.parent, 77, { name: "Builds" }, scope, "edit", "observe");
      const opened = open.mock.results[0];
      if (opened?.type !== "return") {
        throw new Error("Missing topic store");
      }
      vi.spyOn(opened.value, "register").mockRejectedValueOnce(new Error("Write unavailable"));
      const result = await editForumTopicTelegram(input.parent, 77, {
        cfg,
        api: bot.api,
        name: "Releases",
      });
      expect(requests.map(({ method }) => method)).toEqual(["editForumTopic"]);
      expect(result).toMatchObject({
        ok: true,
        name: "Releases",
        warning: expect.stringContaining("Change applied"),
      });
      const check = async () => {
        const page = await prepareTelegramThreadListing(input);
        const target = "123:topic:77";
        expect(page.entries).toMatchObject([{ id: target, name: "Releases" }]);
        expect(page.resolve({ target: "123", threadId: "77" })).toBeUndefined();
        expect(page.resolve({ target })).toMatchObject({
          target,
          threadId: "77",
          name: "Releases",
          source: "observed",
        });
      };
      await check();
      await observeTelegramTopic({
        ...input,
        chatId: input.parent,
        thread: { scope: "dm", id: 77 },
        isDmTopic: true,
      });
      resetTelegramTopicNameCacheForTest();
      await check();
    });
  });

  it.each([
    "accepted",
    "already applied",
    "session write failure",
    "plugin binding",
    "session binding",
  ])("records a private rename only in a dedicated topic session (%s)", async (mode) => {
    await withTopicStore(async () => {
      const storePath = resolveStorePath(undefined, { agentId: "main" });
      const scope = (accountId: string, id: number) => ({
        storePath,
        sessionKey: `agent:main:telegram:${accountId}:direct:123:thread:123:${id}`,
      });
      const opts = {
        cfg: { ...cfg, session: { dmScope: "per-account-channel-peer" as const } },
        api: bot.api,
        accountId: "alerts",
      };
      const before = await recordSessionMetaFromInbound({
        ...scope("alerts", 77),
        ctx: {
          Provider: "telegram",
          ChatType: "direct",
          From: "telegram:direct:123",
          To: "telegram:123",
          AccountId: "alerts",
          MessageThreadId: 77,
          ThreadLabel: "Review an i...",
          ThreadLabelSource: "automatic",
        },
      });
      expect(before?.topicNameSource).toBe("automatic");
      if (mode === "already applied") {
        rejections.push("Bad Request: TOPIC_NOT_MODIFIED");
      }
      if (mode === "plugin binding" || mode === "session binding") {
        const adapter: SessionBindingAdapter = {
          channel: "telegram",
          accountId: "alerts",
          listBySession: () => [],
          resolveByConversation: (conversation) =>
            conversation.conversationId === "123:topic:77"
              ? {
                  bindingId: "invoices",
                  targetKind: "session",
                  targetSessionKey: scope("alerts", 77).sessionKey,
                  conversation,
                  status: "active",
                  boundAt: 1,
                  metadata:
                    mode === "plugin binding"
                      ? {
                          pluginBindingOwner: "plugin",
                          pluginId: "billing",
                          pluginRoot: "/synthetic/billing",
                        }
                      : undefined,
                }
              : null,
        };
        registerSessionBindingAdapter(adapter);
        onTestFinished(() => {
          unregisterSessionBindingAdapter({ channel: "telegram", accountId: "alerts", adapter });
        });
      }
      if (mode === "session write failure") {
        const store = await import("openclaw/plugin-sdk/session-store-runtime");
        const write = vi
          .spyOn(store, "recordSessionMetaFromInbound")
          .mockRejectedValueOnce(new Error("session store unavailable"));
        try {
          const changed = await renameForumTopicTelegram("123", 77, "Invoices", opts);
          expect(write).toHaveBeenCalledOnce();
          expect(changed).toMatchObject({
            ok: true,
            name: "Invoices",
            warning: expect.stringContaining("Check the topic in Telegram before retrying"),
          });
          expect(requests.map(({ method }) => method)).toEqual(["editForumTopic"]);
          expect(await getSessionEntryAsync(scope("alerts", 77))).toEqual(before);
        } finally {
          write.mockRestore();
        }
        // An operator confirmed the current Telegram name before repeating the edit.
        rejections.push("Bad Request: TOPIC_NOT_MODIFIED");
      }
      const edited = await editForumTopicTelegram("123", 77, { ...opts, name: "Invoices" });
      expect(edited.warning).toBeUndefined();
      resetTelegramTopicNameCacheForTest();
      const cache = resolveTelegramTopicNameCacheScope(opts);
      expect(await getTopicMetadata("123", 77, cache)).toMatchObject({
        name: "Invoices",
        nameSource: "explicit",
      });
      const saved = await getSessionEntryAsync(scope("alerts", 77));
      if (mode === "session binding") {
        expect(saved).toEqual(before);
        return;
      }
      expect(saved).toMatchObject({
        topicName: "Invoices",
        topicNameSource: "explicit",
        sessionId: before?.sessionId,
        updatedAt: before?.updatedAt,
      });
      expect(saved?.delivery).toEqual(before?.delivery);
      await editForumTopicTelegram("123", 77, { ...opts, iconCustomEmojiId: "123" });
      expect((await getSessionEntryAsync(scope("alerts", 77)))?.topicName).toBe("Invoices");
      await editForumTopicTelegram("123", 78, { ...opts, name: "Unseen" });
      expect(await getSessionEntryAsync(scope("alerts", 78))).toBeUndefined();
      expect(await getSessionEntryAsync(scope("default", 77))).toBeUndefined();
    });
  });

  it("renames General without treating private topic 1 as General", async () => {
    const opts = { cfg, api: bot.api, name: "Planning" };
    await editForumTopicTelegram("-100123", 1, opts);
    await editForumTopicTelegram("123", 1, opts);
    await expect(
      editForumTopicTelegram("-100123", 1, { ...opts, iconCustomEmojiId: "" }),
    ).rejects.toThrow("without an icon");
    expect(requests).toEqual([
      { method: "editGeneralForumTopic", fields: { chat_id: "-100123", name: "Planning" } },
      {
        method: "editForumTopic",
        fields: { chat_id: "123", message_thread_id: 1, name: "Planning" },
      },
    ]);
  });

  it("validates forum names by code points rather than UTF-16 length", async () => {
    const opts = { cfg, api: bot.api };
    const name = "😀".repeat(128);
    fixture.responseFor = (method) =>
      method === "createForumTopic"
        ? { message_thread_id: 78, name, icon_color: 7322096 }
        : undefined;
    await createForumTopicTelegram("telegram:group:-100123:topic:77", name, opts);
    await editForumTopicTelegram("-100123", 77, { ...opts, name, iconCustomEmojiId: " 123 " });
    await sendTypingTelegram("-100123:topic:77", opts);
    expect(requests.map(({ method }) => method)).toEqual([
      "createForumTopic",
      "editForumTopic",
      "sendChatAction",
    ]);
    expect(requests[0]!.fields).toEqual({ chat_id: "-100123", name });
    expect(requests[1]!.fields).toEqual({
      chat_id: "-100123",
      message_thread_id: 77,
      name,
      icon_custom_emoji_id: "123",
    });
    expect(requests[2]!.fields).toEqual({
      chat_id: "-100123",
      message_thread_id: 77,
      action: "typing",
    });
    for (const invalid of [" ", "😀".repeat(129), "👨‍👩‍👧‍👦".repeat(19)]) {
      await expect(createForumTopicTelegram("-100123", invalid, opts)).rejects.toThrow(
        /required|128/,
      );
      await expect(
        editForumTopicTelegram("-100123", 77, { ...opts, name: invalid }),
      ).rejects.toThrow(/required|128/);
    }
    await expect(editForumTopicTelegram("-100123", 77, opts)).rejects.toThrow(/requires/);
    await expect(
      editForumTopicTelegram("-100123", 77, { ...opts, iconCustomEmojiId: " " }),
    ).rejects.toThrow(/required/);
    await expect(sendStickerTelegram("123", " ", opts)).rejects.toThrow(/file_id is required/);
    await expect(deleteMessageTelegram("123", "321abc", opts)).rejects.toThrow(/Message id/);
    await expect(
      sendLocationTelegram("123", { latitude: 1, longitude: 2, name: "Missing address" }, opts),
    ).rejects.toThrow(/require both/);
    expect(requests).toHaveLength(3);
  });

  it("uses the Telegram poll option and duration boundaries without sending invalid polls", async () => {
    const poll = {
      question: " Ready? ",
      options: Array.from({ length: 12 }, (_, index) => `Option ${index}`),
    };
    for (const durationSeconds of [5, 604800]) {
      await sendPollTelegram("123", { ...poll, durationSeconds }, { cfg, api: bot.api });
    }
    expect(
      requests.map(({ fields }) => [fields.question, fields.options, fields.open_period]),
    ).toEqual([
      ["Ready?", poll.options.map((text) => ({ text })), 5],
      ["Ready?", poll.options.map((text) => ({ text })), 604800],
    ]);
    for (const invalid of [
      { durationSeconds: 4 },
      { durationSeconds: 604801 },
      { durationHours: 1 },
    ]) {
      await expect(
        sendPollTelegram("123", { ...poll, ...invalid }, { cfg, api: bot.api }),
      ).rejects.toThrow(/duration/);
    }
    expect(requests).toHaveLength(2);
  });

  it.each([
    { gatewayClientScopes: undefined },
    { gatewayClientScopes: ["operator.write"] },
    { gatewayClientScopes: ["operator.admin"] },
  ])(
    "reaches target persistence only for internal or admin send authority ($gatewayClientScopes)",
    async ({ gatewayClientScopes }) => {
      const read = vi
        .spyOn(configMutation, "readConfigFileSnapshotForWrite")
        .mockRejectedValue(new Error("isolated persistence boundary unavailable"));
      vi.spyOn(cronStore, "loadCronStore").mockResolvedValue({ version: 1, jobs: [] });
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: 123, type: "private" } : undefined;
      await sendMessageTelegram("@fixture", "Delivered regardless of writeback permission", {
        cfg,
        api: bot.api,
        gatewayClientScopes,
      });
      expect(read).toHaveBeenCalledTimes(
        gatewayClientScopes === undefined || gatewayClientScopes.includes("operator.admin") ? 1 : 0,
      );
      expect(requests.map(({ method }) => method)).toEqual(["getChat", "sendMessage"]);
    },
  );

  it("keeps private captions and media paths out of logs", async () => {
    const info = vi.spyOn(sendLogger, "info");
    const text = "private outbound payload";
    await sendMessageTelegram("123:topic:77", text, {
      cfg,
      api: bot.api,
      mediaUrl: photoPath,
      mediaLocalRoots: [mediaDir],
    });
    const logs = info.mock.calls.map(([message]) => message).join("\n");
    expect(logs).not.toContain(text);
    expect(logs).not.toContain(photoPath);
  });

  it("encodes interactive destinations without leaking invalid or competing actions", async () => {
    await sendMessageTelegram("123", "Choose", {
      cfg,
      api: bot.api,
      buttons: [
        [
          { text: "Open", callback_data: "ignored", url: "https://example.com", style: "primary" },
          { text: "Launch", web_app: { url: "https://example.com/app" } },
          { text: "", callback_data: "invalid" },
        ],
        [{ text: "Choose", callback_data: "env|prod" }],
      ],
    });
    expect(requests[0]!.fields.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: "Open", url: "https://example.com", style: "primary" },
          { text: "Launch", web_app: { url: "https://example.com/app" } },
        ],
        [{ text: "Choose", callback_data: "env|prod" }],
      ],
    });
    await sendStickerTelegram("123", " file-id ", {
      cfg,
      api: bot.api,
      replyToMessageId: Number.NaN,
    });
    expect(requests[1]).toEqual({
      method: "sendSticker",
      fields: { chat_id: "123", sticker: "file-id" },
    });
  });

  it("rejects a malformed accepted poll response without fabricating a message identity", async () => {
    fixture.responseFor = () => ({
      chat: { id: 123, type: "private" },
      poll: { id: "malformed" },
    });
    const sending = sendPollTelegram(
      "123",
      { question: "Ready?", options: ["Yes", "No"] },
      { cfg, api: bot.api },
    );
    await expect(sending).rejects.toThrow(/returned no message_id/);
    expect(requests.map(({ method }) => method)).toEqual(["sendPoll"]);
  });

  describe("edit recovery", () => {
    afterEach(resetGlobalHookRunner);
    it.each(["caption", "auto"] as const)(
      "preserves rich list caption rendering during a %s edit",
      async (editMode) => {
        if (editMode === "auto") {
          rejections.push("Bad Request: there is no text in the message to edit");
        }
        await editMessageTelegram(
          "123",
          321,
          "<ul><li>First</li><li>Second</li></ul><aside>Note</aside>",
          { cfg, api: bot.api, editMode },
        );
        expect(requests.at(-1)?.method).toBe("editMessageCaption");
        expect(requests.at(-1)?.fields.caption).toBe(
          "• First\n• Second\n<blockquote>Note</blockquote>",
        );
      },
    );

    it("keeps a markup-heavy caption edit within the limit after an HTML rejection", async () => {
      rejections.push("Bad Request: can't parse entities");
      await editMessageTelegram("123", 321, `**${"x".repeat(1024)}**`, {
        cfg,
        api: bot.api,
        editMode: "caption",
      });
      expect(requests.map(({ method }) => method)).toEqual([
        "editMessageCaption",
        "editMessageCaption",
      ]);
      expect(requests.map(({ fields }) => fields.caption)).toEqual([
        `<b>${"x".repeat(1024)}</b>`,
        "x".repeat(1024),
      ]);
      expect(requests[1]?.fields.parse_mode).toBeUndefined();
    });

    it("edits the existing caption when Telegram reports no text to edit", async () => {
      rejections.push("Bad Request: there is no text in the message to edit");
      await editMessageTelegram("123", 321, "<b>visible</b>", {
        cfg: {
          channels: {
            telegram: { ...cfg.channels.telegram, richMessages: false, linkPreview: false },
          },
        },
        api: bot.api,
        textMode: "html",
        editMode: "auto",
        buttons: [],
      });
      expect(requests.map(({ method }) => method)).toEqual([
        "editMessageText",
        "editMessageCaption",
      ]);
      expect(requests.map(({ fields }) => fields.text ?? fields.caption)).toEqual([
        "<b>visible</b>",
        "<b>visible</b>",
      ]);
      for (const { fields } of requests) {
        expect(fields.message_id).toBe(321);
        expect(fields.reply_markup).toEqual({ inline_keyboard: [] });
      }
    });

    it.each([
      { count: 501, list: false },
      { count: 251, list: true },
    ])("keeps every item in a $count-block rich edit (list: $list)", async ({ count, list }) => {
      const tokens = Array.from(
        { length: count },
        (_, index) => `P${String(index).padStart(3, "0")}`,
      );
      const text = tokens.map((token) => `${list ? "- " : ""}${token}`).join(list ? "\n" : "\n\n");
      rejections.push("Bad Request: RICH_MESSAGE_BLOCKS_TOO_MANY");
      await editMessageTelegram("123", 321, text, {
        cfg: { channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } },
        api: bot.api,
      });
      expect(requests.map(({ method }) => method)).toEqual(["editMessageText", "editMessageText"]);
      expect(JSON.stringify(requests.at(-1)!.fields).match(/P\d{3}/g)).toEqual(tokens);
      expect(requests.every(({ fields }) => fields.reply_markup === undefined)).toBe(true);
    });

    it.each([undefined, true])(
      "resolves named-account edit previews with explicit override %s",
      async (linkPreview) => {
        rejections.push("Bad Request: RICH_MESSAGE_URL_INVALID");
        await editMessageTelegram("123", 321, "**Read** https://example.com", {
          cfg: {
            channels: {
              telegram: {
                ...cfg.channels.telegram,
                richMessages: true,
                linkPreview: true,
                accounts: { worker: { linkPreview: false } },
              },
            },
          },
          accountId: "worker",
          token: cfg.channels.telegram.botToken,
          api: bot.api,
          linkPreview,
        });
        expect(requests.map(({ fields }) => fields.link_preview_options)).toEqual(
          Array(2).fill(linkPreview === true ? undefined : { is_disabled: true }),
        );
      },
    );

    it("keeps styled HTML link labels on rich edit fallback and rejects oversized replacement atomically", async () => {
      const richCfg = { channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } };
      rejections.push("Bad Request: RICH_MESSAGE_URL_INVALID");
      await editMessageTelegram(
        "123",
        321,
        '<details><summary>More</summary><p><a href="https://example.com">**Download**</a></p></details>',
        { cfg: richCfg, api: bot.api },
      );
      expect(JSON.stringify(requests[0]!.fields.rich_message)).toContain(
        '"url":"https://example.com"',
      );
      expect(requests[1]!.fields.text).toBe("More\nDownload");
      rejections.push("Bad Request: RICH_MESSAGE_URL_INVALID", "Bad Request: message is too long");
      const text = `START${"x".repeat(4100)}END`;
      await expect(
        editMessageTelegram("123", 321, text, { cfg: richCfg, api: bot.api }),
      ).rejects.toThrow("message is too long");
      expect(requests.slice(2).map(({ method }) => method)).toEqual([
        "editMessageText",
        "editMessageText",
      ]);
      expect(requests.at(-1)!.fields.text).toBe(text);
    });
  });

  it("preserves indented code through the shared payload path in newline mode", async () => {
    const first = "A".repeat(128);
    const second = "B".repeat(128);
    await sendTextMediaPayload({
      channel: "telegram",
      ctx: {
        cfg: {
          channels: {
            telegram: {
              ...fixture.cfg.channels.telegram,
              richMessages: false,
              textChunkLimit: 512,
              streaming: { chunkMode: "length" },
            },
          },
        },
        to: "123",
        text: "",
        payload: { text: `    ${first}\n\n    ${second}` },
        formatting: { textLimit: 256, chunkMode: "newline" },
        deps: { sendTelegram: sendMessageTelegram },
      },
      adapter: telegramOutbound,
    });

    const chunks = fixture.requests
      .filter(({ method }) => method === "sendMessage")
      .map(({ fields }) => {
        expect(fields.parse_mode).toBe("HTML");
        if (typeof fields.text !== "string") {
          throw new Error("Expected a string Telegram sendMessage text");
        }
        return fields.text;
      });
    const code = chunks.map((html) => {
      expect(html.length).toBeLessThanOrEqual(256);
      expect(html).toMatch(/^<pre><code>[\s\S]+<\/code><\/pre>$/u);
      return html.slice("<pre><code>".length, -"</code></pre>".length);
    });
    expect(code.join("")).toBe(`${first}\n\n${second}\n`);
  });
});
