import fs from "node:fs/promises";
import path from "node:path";
import { AbortController as TelegramAbortController } from "abort-controller";
import { HttpError } from "grammy";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import * as configMutation from "openclaw/plugin-sdk/config-mutation";
import * as cronStore from "openclaw/plugin-sdk/cron-store-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  resetGlobalHookRunner,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { sendTextMediaPayload } from "openclaw/plugin-sdk/reply-payload";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getOrCreateAccountThrottler } from "./account-throttler.js";
import { apiThrottler } from "./bot.runtime.js";
import { telegramPlugin } from "./channel.js";
import { isSafeToRetrySendError } from "./network-errors.js";
import { telegramOutbound } from "./outbound-adapter.js";
import type { InputRichBlock } from "./rich-block-model.js";
import { sendLogger, withTelegramApiContext } from "./send-context.js";
import {
  createForumTopicTelegram,
  deleteMessageTelegram,
  editForumTopicTelegram,
  editMessageTelegram,
  pinMessageTelegram,
  reactMessageTelegram,
  resetTelegramClientOptionsCacheForTests,
  sendLocationTelegram,
  sendMessageTelegram,
  sendPollTelegram,
  sendStickerTelegram,
  sendTypingTelegram,
  unpinMessageTelegram,
} from "./send.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";

const mediaMarkdown = (count: number, separator = "\n\n") =>
  Array.from(
    { length: count },
    (_, index) =>
      `<figure><img src="https://example.com/${index + 1}.jpg"/><figcaption>photo-${index + 1}</figcaption></figure>`,
  ).join(separator);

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

  it.each([20, 21])("delivers every item and tail of a %i-media rich send", async (count) => {
    const urls = Array.from(
      { length: count },
      (_, index) => `https://example.com/${index + 1}.jpg`,
    );
    const text = `${urls.map((url) => `<img src="${url}"/>`).join("\n\n")}\n\nTAIL`;
    const result = await sendMessageTelegram("123", text, {
      cfg: { channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } },
      api: bot.api,
    });
    expect(requests.map(({ method }) => method)).toEqual(
      count === 20 ? ["sendRichMessage"] : ["sendRichMessage", "sendRichMessage"],
    );
    const pages = requests.map(({ fields }) => JSON.stringify(fields.rich_message));
    const delivered = pages.map((page) => page.match(/https:\/\/example\.com\/\d+\.jpg/g) ?? []);
    expect(delivered.map((media) => media.length)).toEqual(count === 20 ? [20] : [20, 1]);
    expect(delivered.flat()).toEqual(urls);
    expect(pages.at(-1)).toContain("TAIL");
    expect(result.receipt?.platformMessageIds ?? [result.messageId]).toEqual(
      count === 20 ? ["1"] : ["1", "2"],
    );
  });

  it.each([
    { wrapper: "details", length: 101, captioned: false, list: false },
    { wrapper: "tg-collage", length: 101, captioned: false, list: false },
    { wrapper: "details", length: 100, captioned: true, list: false },
    { wrapper: "details", length: 101, captioned: true, list: false },
    { wrapper: "details", length: 99, captioned: true, list: true },
    { wrapper: "details", length: 99, captioned: true, list: false },
  ])(
    "keeps ordered pages when $wrapper uses $length of 100 characters (captioned: $captioned, list: $list)",
    async ({ wrapper, length, captioned, list }) => {
      const label = "s".repeat(length);
      const urls = Array.from({ length: 21 }, (_, index) => `https://example.com/${index + 1}.jpg`);
      const inside = list ? "abc" : "Read this after the last photo.";
      const body = list
        ? `<ul><li>${mediaMarkdown(21, "")}<p>${inside}</p></li></ul>`
        : captioned
          ? `${mediaMarkdown(21, "")}<div>${inside}</div>`
          : urls.map((url) => `<img src="${url}"/>`).join("");
      const tag = wrapper === "details" ? "summary" : "figcaption";
      const text = `<${wrapper}><${tag}>${label}</${tag}>${body}</${wrapper}>\n\nTAIL`;
      const result = await sendMessageTelegram("123", text, {
        cfg: { channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } },
        api: bot.api,
        textLimit: 100,
      });

      const photos = urls.map((media, index) => {
        const photo = { type: "photo", media };
        return captioned
          ? { type: "photo", photo, caption: { text: `photo-${index + 1}` } }
          : { type: "photo", photo };
      });
      const first = photos.slice(0, 20);
      const last = photos.slice(20);
      const tail = { type: "paragraph", text: "TAIL" };
      const details = (blocks: unknown[]) => ({
        type: "details",
        summary: label,
        blocks: list ? [{ type: "list", items: [{ blocks }] }] : blocks,
      });
      const expected =
        wrapper === "details"
          ? [
              [details(first)],
              [details(captioned ? [...last, { type: "paragraph", text: inside }] : last)],
              [tail],
            ]
          : [
              [{ type: "collage", caption: { text: label }, blocks: first }],
              [{ type: "collage", blocks: last }, tail],
            ];
      expect(requests).toEqual(
        expected.map((blocks) => ({
          method: "sendRichMessage",
          fields: { chat_id: "123", rich_message: { blocks } },
        })),
      );
      expect(result.receipt?.platformMessageIds).toEqual(
        expected.map((_, index) => String(index + 1)),
      );
    },
  );

  it("respects the configured rich text target while grouping 21 captioned photos", async () => {
    const summary = "s".repeat(10);
    const caption = "x".repeat(100);
    const urls = Array.from({ length: 21 }, (_, i) => `https://example.com/${i + 1}.jpg`);
    const figures = urls
      .map((url) => `<figure><img src="${url}"/><figcaption>${caption}</figcaption></figure>`)
      .join("");
    const result = await sendMessageTelegram(
      "123",
      `<details><summary>${summary}</summary>${figures}</details>`,
      {
        cfg: {
          channels: {
            telegram: { ...cfg.channels.telegram, richMessages: true, textChunkLimit: 1024 },
          },
        },
        api: bot.api,
      },
    );
    expect(requests.length).toBe(3);
    expect(requests).toEqual(
      [urls.slice(0, 10), urls.slice(10, 20), urls.slice(20)].map((group) => ({
        method: "sendRichMessage",
        fields: {
          chat_id: "123",
          rich_message: {
            blocks: [
              {
                type: "details",
                summary,
                blocks: group.map((media) => ({
                  type: "photo",
                  photo: { type: "photo", media },
                  caption: { text: caption },
                })),
              },
            ],
          },
        },
      })),
    );
    expect(result.receipt?.platformMessageIds).toEqual(["1", "2", "3"]);
  });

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
    let platformCurrent = true;
    const options = {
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
  });

  it("validates forum names by code points rather than UTF-16 length", async () => {
    const opts = { cfg, api: bot.api };
    const name = "😀".repeat(128);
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
    it.each([
      { count: 20, native: false },
      { count: 21, native: false },
      { count: 20, native: true },
      { count: 21, native: true },
    ])(
      "edits all $count media without truncation (native blocks: $native)",
      async ({ count, native }) => {
        const text = `${mediaMarkdown(count)}\n\nTAIL`;
        const blocks: InputRichBlock[] = [
          ...Array.from({ length: count }, (_, index): InputRichBlock => ({
            type: "photo",
            photo: { type: "photo", media: `https://example.com/${index + 1}.jpg` },
            caption: { text: `photo-${index + 1}` },
          })),
          { type: "paragraph", text: "TAIL" },
        ];
        await editMessageTelegram("123", 321, native ? "not the native projection" : text, {
          cfg: { channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } },
          api: bot.api,
          ...(native ? { richMessage: { blocks } } : {}),
        });
        expect(requests.map(({ method }) => method)).toEqual(["editMessageText"]);
        const fields = requests[0]!.fields;
        expect(fields.message_id).toBe(321);
        if (count === 20) {
          expect(fields.rich_message).toBeDefined();
          expect(fields.text).toBeUndefined();
        } else {
          expect(fields.rich_message).toBeUndefined();
          expect(fields.text).toBe(
            Array.from(
              { length: count },
              (_, index) => `photo-${index + 1} https://example.com/${index + 1}.jpg`,
            ).join("\n") + "\nTAIL",
          );
        }
        expect(JSON.stringify(fields).match(/https:\/\/example\.com\/\d+\.jpg/g)).toEqual(
          Array.from({ length: count }, (_, index) => `https://example.com/${index + 1}.jpg`),
        );
        expect(JSON.stringify(fields)).toContain("TAIL");
      },
    );

    it.each([
      { length: 4001, character: "x" },
      { length: 4096, character: "x" },
      { length: 4097, character: "x" },
      { length: 4096, character: "😀" },
      { length: 4097, character: "😀" },
    ])(
      "bounds the complete $length-character 21-media replacement with $character before HTTP",
      async ({ length, character }) => {
        const prefix =
          Array.from(
            { length: 21 },
            (_, index) => `photo-${index + 1} https://example.com/${index + 1}.jpg`,
          ).join("\n") + "\n";
        const tail = `${character.repeat(length - prefix.length - 4)}TAIL`;
        const result = editMessageTelegram("123", 321, `${mediaMarkdown(21)}\n\n${tail}`, {
          cfg: { channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } },
          api: bot.api,
          buttons,
          linkPreview: false,
        });
        if (length > 4096) {
          await expect(result).rejects.toThrow(
            "complete plain fallback is 4097 characters, exceeding the 4096-character edit limit",
          );
          expect(requests).toEqual([]);
        } else {
          await expect(result).resolves.toMatchObject({
            ok: true,
            messageId: "321",
            chatId: "123",
          });
          expect(requests).toEqual([
            {
              method: "editMessageText",
              fields: {
                chat_id: "123",
                message_id: 321,
                text: prefix + tail,
                link_preview_options: { is_disabled: true },
                reply_markup: { inline_keyboard: buttons },
              },
            },
          ]);
        }
      },
    );

    it.each([4001, 4096])("recovers a complete %i-character rich edit", async (length) => {
      const text = `START${"x".repeat(length - 8)}END`;
      rejections.push("Bad Request: RICH_MESSAGE_URL_INVALID");
      await editMessageTelegram("123", 321, text, {
        cfg: { channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } },
        api: bot.api,
      });
      expect(requests.map(({ method }) => method)).toEqual(["editMessageText", "editMessageText"]);
      expect(requests[0]!.fields.rich_message).toBeDefined();
      expect(requests[1]!.fields).toEqual({ chat_id: "123", message_id: 321, text });
    });

    it("keeps literal fallback entities in UTF-16 units when guarding edit length", async () => {
      rejections.push("Bad Request: can't parse entities");
      await editMessageTelegram("123", 321, "<pre>😀 README.md</pre>", {
        cfg,
        api: bot.api,
        textMode: "html",
      });
      expect(requests.map(({ method }) => method)).toEqual(["editMessageText", "editMessageText"]);
      expect(requests[1]?.fields).toMatchObject({
        message_id: 321,
        text: "😀 README.md",
        entities: [{ type: "pre", offset: 0, length: 12 }],
      });
      expect(requests[1]?.fields.parse_mode).toBeUndefined();
    });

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
      rejections.push("Bad Request: RICH_MESSAGE_URL_INVALID");
      const text = `START${"x".repeat(4100)}END`;
      await expect(
        editMessageTelegram("123", 321, text, { cfg: richCfg, api: bot.api }),
      ).rejects.toThrow(
        "complete plain fallback is 4108 characters, exceeding the 4096-character edit limit",
      );
      expect(requests.slice(2).map(({ method }) => method)).toEqual(["editMessageText"]);
      expect(requests.at(-1)!.fields.rich_message).toBeDefined();
    });
  });

  const ABORT_SETTLE_TIMEOUT_MS = 5_000;

  async function awaitWithin<T>(promise: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${label} did not settle within ${ABORT_SETTLE_TIMEOUT_MS}ms`)),
            ABORT_SETTLE_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  function unwrapTelegramTransportError(error: unknown): unknown {
    let current = error;
    const seen = new Set<unknown>();
    while (current && typeof current === "object" && !seen.has(current)) {
      seen.add(current);
      if (current instanceof HttpError) {
        current = current.error;
        continue;
      }
      if (current instanceof Error && current.cause !== undefined) {
        current = current.cause;
        continue;
      }
      break;
    }
    return current;
  }

  function findTelegramHttpError(error: unknown): HttpError | undefined {
    let current = error;
    const seen = new Set<unknown>();
    while (current && typeof current === "object" && !seen.has(current)) {
      seen.add(current);
      if (current instanceof HttpError) {
        return current;
      }
      if (current instanceof Error && current.cause !== undefined) {
        current = current.cause;
        continue;
      }
      break;
    }
    return undefined;
  }

  function expectAbortedNotTimedOut(error: unknown) {
    const httpError = findTelegramHttpError(error);
    expect(httpError).toBeInstanceOf(HttpError);
    const rootCause = unwrapTelegramTransportError(httpError);
    expect(rootCause).toBeInstanceOf(Error);
    if (rootCause instanceof Error) {
      expect(rootCause.name).toBe("AbortError");
      expect((rootCause as NodeJS.ErrnoException).code).not.toBe("ETIMEDOUT");
      expect(rootCause.message).not.toMatch(/timed out/i);
    }
  }

  it("aborts an in-flight upload on caller cancellation without retrying and unblocks the next message", async () => {
    const uploadCfg = configForToken("123456:telegram-upload-abort");
    const held = {
      arrived: createDeferred<void>(),
      release: createDeferred<void>(),
      closed: createDeferred<void>(),
    };
    fixture.requestHold = held;
    const controller = new AbortController();
    const upload = sendMessageTelegram("123", "", {
      cfg: uploadCfg,
      mediaUrl: photoPath,
      mediaLocalRoots: [mediaDir],
      signal: controller.signal,
    }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    let followUp: Promise<unknown> | undefined;
    try {
      await held.arrived.promise;
      followUp = sendMessageTelegram("123", "Agent was aborted.", { cfg: uploadCfg });
      controller.abort(new Error("stopped"));

      await awaitWithin(held.closed.promise, "upload socket close");
      const uploadOutcome = await awaitWithin(upload, "upload settlement");
      expect("error" in uploadOutcome).toBe(true);
      if ("error" in uploadOutcome) {
        expect(uploadOutcome.error).not.toBeInstanceOf(PlatformMessageNotDispatchedError);
        expect(isSafeToRetrySendError(uploadOutcome.error)).toBe(false);
        expectAbortedNotTimedOut(uploadOutcome.error);
      }

      await expect(awaitWithin(followUp, "abort follow-up")).resolves.toMatchObject({
        chatId: "123",
      });
      expect(requests.map(({ method }) => method)).toEqual(["sendPhoto", "sendMessage"]);
      expect(requests[1]?.fields.text).toBe("Agent was aborted.");
    } finally {
      held.release.resolve();
      await Promise.allSettled([upload, ...(followUp ? [followUp] : [])]);
    }
  });

  it("aborts an in-flight upload through the Telegram message action when ctx.abortSignal fires", async () => {
    await withOpenClawTestState({ prefix: "telegram-action-upload-abort-" }, async () => {
      resetTelegramClientOptionsCacheForTests();
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
      );
      const actionCfg = configForToken("123456:telegram-action-upload-abort");
      const held = {
        arrived: createDeferred<void>(),
        release: createDeferred<void>(),
        closed: createDeferred<void>(),
      };
      fixture.requestHold = held;
      const controller = new AbortController();
      const upload = Promise.resolve(
        telegramPlugin.actions!.handleAction!({
          channel: "telegram",
          action: "send",
          cfg: actionCfg,
          skipQueue: true,
          abortSignal: controller.signal,
          mediaLocalRoots: [mediaDir],
          params: {
            to: "123",
            media: photoPath,
          },
        }),
      ).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      let followUp: Promise<unknown> | undefined;
      try {
        await Promise.race([
          held.arrived.promise,
          upload.then((settled) => {
            throw new Error(
              `action upload settled before HTTP arrival: ${"error" in settled ? String(settled.error) : JSON.stringify(settled.result)}`,
            );
          }),
        ]);
        followUp = sendMessageTelegram("123", "Agent was aborted.", { cfg: actionCfg });
        controller.abort(new Error("stopped"));

        await awaitWithin(held.closed.promise, "action upload socket close");
        const uploadOutcome = await awaitWithin(upload, "action upload settlement");
        expect("error" in uploadOutcome).toBe(true);
        if ("error" in uploadOutcome) {
          expect(uploadOutcome.error).not.toBeInstanceOf(PlatformMessageNotDispatchedError);
          expect(isSafeToRetrySendError(uploadOutcome.error)).toBe(false);
          expectAbortedNotTimedOut(uploadOutcome.error);
        }

        await expect(awaitWithin(followUp, "action abort follow-up")).resolves.toMatchObject({
          chatId: "123",
        });
        expect(requests.map(({ method }) => method)).toEqual(["sendPhoto", "sendMessage"]);
        expect(requests[1]?.fields.text).toBe("Agent was aborted.");
      } finally {
        held.release.resolve();
        await Promise.allSettled([upload, ...(followUp ? [followUp] : [])]);
        resetPluginRuntimeStateForTest();
      }
    });
  });

  it("aborts a stalled later attachment on timeout without losing earlier partial receipts", async () => {
    const uploadCfg = configForToken("123456:telegram-multi-upload-abort");
    const docPath = path.join(mediaDir, "report.txt");
    await fs.writeFile(docPath, "hello");
    const held = {
      arrived: createDeferred<void>(),
      release: createDeferred<void>(),
      closed: createDeferred<void>(),
    };
    const originalHandleRequest = fixture.handleRequest;
    fixture.handleRequest = (method, fields, response) => {
      if (method === "sendPhoto") {
        fixture.requestHold = held;
      }
      return originalHandleRequest?.(method, fields, response) ?? false;
    };
    const controller = new AbortController();
    const upload = sendMessageTelegram("123", "", {
      cfg: uploadCfg,
      mediaUrls: [photoPath, docPath],
      mediaLocalRoots: [mediaDir],
      signal: controller.signal,
    }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    let notice: Promise<unknown> | undefined;
    try {
      await held.arrived.promise;
      expect(requests.map(({ method }) => method)).toEqual(["sendPhoto", "sendDocument"]);
      notice = sendMessageTelegram("123", "Run timed out.", { cfg: uploadCfg });
      controller.abort(new Error("timed out"));

      await awaitWithin(held.closed.promise, "stalled document socket close");
      const uploadOutcome = await awaitWithin(upload, "multi-upload settlement");
      expect("error" in uploadOutcome).toBe(true);
      if ("error" in uploadOutcome) {
        expect(isChannelPartialDeliveryError(uploadOutcome.error)).toBe(true);
        if (isChannelPartialDeliveryError(uploadOutcome.error)) {
          expect(uploadOutcome.error.deliveryResult.messageIds).toEqual(["1"]);
          expect(uploadOutcome.error.deliveryResult.receipt?.parts).toHaveLength(1);
          const cause =
            uploadOutcome.error instanceof Error ? uploadOutcome.error.cause : undefined;
          expect(cause).toBeDefined();
          expect(cause).not.toBeInstanceOf(PlatformMessageNotDispatchedError);
          expect(isSafeToRetrySendError(cause)).toBe(false);
          expectAbortedNotTimedOut(cause);
        }
      }

      await expect(awaitWithin(notice, "timeout notice")).resolves.toMatchObject({ chatId: "123" });
      expect(requests.map(({ method }) => method)).toEqual([
        "sendPhoto",
        "sendDocument",
        "sendMessage",
      ]);
      expect(requests[2]?.fields.text).toBe("Run timed out.");
    } finally {
      fixture.handleRequest = originalHandleRequest;
      held.release.resolve();
      await Promise.allSettled([upload, ...(notice ? [notice] : [])]);
    }
  });

  it.each(["caller", "call"] as const)(
    "preserves both caller and per-call abort signals in withTelegramApiContext (%s aborts)",
    async (which) => {
      const signalCfg = configForToken(`123456:telegram-combined-signal-${which}`);
      const held = {
        arrived: createDeferred<void>(),
        release: createDeferred<void>(),
        closed: createDeferred<void>(),
      };
      fixture.requestHold = held;
      const caller = new AbortController();
      const perCall = new TelegramAbortController();
      const outcome = withTelegramApiContext({ cfg: signalCfg, signal: caller.signal }, ({ api }) =>
        api.sendMessage("123", "combined", undefined, perCall.signal),
      ).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      try {
        await held.arrived.promise;
        if (which === "caller") {
          caller.abort(new Error("caller stopped"));
        } else {
          perCall.abort();
        }
        await awaitWithin(held.closed.promise, `combined signal (${which}) socket close`);
        const settled = await awaitWithin(outcome, `combined signal (${which}) settlement`);
        expect("error" in settled).toBe(true);
        if ("error" in settled) {
          expectAbortedNotTimedOut(settled.error);
        }
      } finally {
        held.release.resolve();
        await Promise.allSettled([outcome]);
      }
    },
  );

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
