import type { Socket } from "node:net";
import { Bot } from "grammy";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getOrCreateAccountThrottler, runReplaceableTelegramRequest } from "./account-throttler.js";
import { asTelegramClientFetch } from "./client-fetch.js";
import { createTelegramDraftStream } from "./draft-stream.js";
import { TelegramRequestNotStartedError } from "./network-errors.js";
import { resetTelegramAccountThrottlersForTest } from "./runtime.test-support.js";
import {
  deleteMessageTelegram,
  editMessageTelegram,
  resetTelegramClientOptionsCacheForTests,
  sendDiceTelegram,
  sendMessageTelegram,
} from "./send.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";

describe("Telegram request contracts through real clients", () => {
  const fixture = useTelegramHttpFixture();
  const limitedClient = () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { botToken, apiRoot } = fixture.cfg.channels.telegram;
    const bot = new Bot(botToken, { client: { apiRoot } });
    bot.api.config.use(getOrCreateAccountThrottler(botToken).transformer);
    return bot;
  };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetTelegramAccountThrottlersForTest();
  });

  it.each(["current", "retired"] as const)(
    "queued unfinished preview retains network authority (%s writer)",
    async (writer) => {
      const bot = limitedClient();
      const entered = createDeferred<void>();
      bot.api.config.use((prev, method, payload, signal) => {
        if (method === "editMessageText") {
          entered.resolve();
        }
        return prev(method, payload, signal);
      });
      let current = true;
      const stream = createTelegramDraftStream({
        api: bot.api,
        chatId: -1001,
        thread: { id: 2, scope: "forum" },
      });
      const authority = () => {
        if (!current) {
          throw new Error("preview writer retired");
        }
      };
      stream.update("seed preview", { assertPlatformSendAuthorized: authority });
      await stream.flush();
      await vi.advanceTimersByTimeAsync(4_000);
      const hold = { arrived: createDeferred<void>(), release: createDeferred<void>() };
      fixture.requestHold = hold;
      const blocker = runReplaceableTelegramRequest(() =>
        bot.api.sendMessage(-1001, "queue blocker", { message_thread_id: 1 }),
      );
      try {
        await hold.arrived.promise;
        stream.update("queued preview", { assertPlatformSendAuthorized: authority });
        const flushed = stream.flush();
        await entered.promise;
        current = writer === "current";
        await vi.advanceTimersByTimeAsync(4_000);
        hold.release.resolve();
        await blocker;
        await flushed;
        expect(
          fixture.requests
            .filter(({ method }) => method === "editMessageText")
            .map(({ fields }) => fields.text),
        ).toEqual(writer === "current" ? ["queued preview"] : []);
      } finally {
        hold.release.resolve();
        await Promise.allSettled([blocker, stream.discard()]);
      }
    },
  );

  it.each([
    { method: "sendMessage", queued: false, writer: "replaced", expectedSends: 1 },
    { method: "sendMessage", queued: false, writer: "current", expectedSends: 2 },
    { method: "sendMessage", queued: true, writer: "current", expectedSends: 1 },
    { method: "sendMessage", queued: true, writer: "replaced", expectedSends: 0 },
    { method: "sendDice", queued: true, writer: "current", expectedSends: 1 },
    { method: "sendDice", queued: true, writer: "replaced", expectedSends: 0 },
  ])(
    "rechecks $writer writer of $method after flood wait (queued topic: $queued)",
    async ({ method, queued, writer, expectedSends }) => {
      const bot = limitedClient();
      const entered = createDeferred<void>();
      if (queued) {
        bot.api.config.use((prev, apiMethod, payload, signal) => {
          if ((payload as { message_thread_id?: unknown }).message_thread_id === 2) {
            entered.resolve();
          }
          return prev(apiMethod, payload, signal);
        });
      }
      const startedAt = Date.now();
      const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
      if (queued) {
        fixture.requestHold = held;
      }
      fixture.rejections.push({
        error_code: 429,
        description: "Too Many Requests: retry after 5",
        parameters: { retry_after: 5 },
      });
      let current = true;
      const errorMessage = queued ? "group session writer replaced" : "session writer replaced";
      const assertCurrent = () => {
        if (!current) {
          throw new Error(errorMessage);
        }
      };
      const send = (topic: number | undefined, authorized: boolean) => {
        const to = queued ? "-1001" : "123";
        const opts = {
          cfg: fixture.cfg,
          api: bot.api,
          messageThreadId: topic,
          assertPlatformSendAuthorized: authorized ? assertCurrent : undefined,
        };
        const sending: Promise<{ messageId: string }> =
          authorized && method === "sendDice"
            ? sendDiceTelegram(to, undefined, opts)
            : sendMessageTelegram(to, queued ? `Topic ${topic} final` : "Final after flood", opts);
        return sending.then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        );
      };
      const blocker = queued ? send(1, false) : undefined;
      if (queued) {
        await held.arrived.promise;
      }
      const pending = send(queued ? 2 : undefined, true);
      if (queued) {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.waitFor(() => expect(fixture.requests).toHaveLength(1));
      }
      current = writer === "current";
      held.release.resolve();
      if (queued) {
        await vi.advanceTimersByTimeAsync(4_900);
        expect(fixture.requests).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await blocker).toMatchObject({ result: { messageId: expect.any(String) } });
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(5_000);
      } else {
        await vi.advanceTimersByTimeAsync(5_000);
      }
      const settled = await pending;
      const requests = queued
        ? fixture.requests.filter(({ fields }) => fields.message_thread_id === 2)
        : fixture.requests;
      expect(requests.map((request) => request.method)).toEqual(
        Array.from({ length: expectedSends }, () => method),
      );
      if (writer === "replaced") {
        expect("error" in settled && String(settled.error)).toContain(errorMessage);
      } else {
        expect(settled).toMatchObject({ result: { messageId: expect.any(String) } });
      }
    },
  );

  it.each(["not-started", "connect-timeout", "ambiguous"] as const)(
    "preserves %s custody through grammY's transport error envelope",
    async (kind) => {
      let attempts = 0;
      const error =
        kind === "not-started"
          ? new TelegramRequestNotStartedError()
          : kind === "connect-timeout"
            ? Object.assign(new Error("Connect Timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" })
            : new Error("Network request for 'sendMessage' failed after 1 attempts.");
      const bot = new Bot(fixture.cfg.channels.telegram.botToken, {
        client: {
          apiRoot: fixture.cfg.channels.telegram.apiRoot,
          fetch: asTelegramClientFetch(async () => {
            attempts += 1;
            throw error;
          }),
        },
      });
      const sending = sendMessageTelegram("123", "Never accepted", {
        cfg: fixture.cfg,
        api: bot.api,
        retry: { attempts: 2, minDelayMs: 0, maxDelayMs: 0, jitter: 0 },
      });
      if (kind === "not-started") {
        await expect(sending).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);
      } else {
        await expect(sending).rejects.not.toBeInstanceOf(PlatformMessageNotDispatchedError);
      }
      expect(attempts).toBe(kind === "ambiguous" ? 1 : 2);
    },
  );

  it("frees a stopped stream's preview turn after its queued preview settles", async () => {
    const bot = limitedClient();
    const stopping = createTelegramDraftStream({
      api: bot.api,
      chatId: -1001,
      thread: { id: 9, scope: "forum" },
    });
    const live = createTelegramDraftStream({
      api: bot.api,
      chatId: -1001,
      thread: { id: 7, scope: "forum" },
    });
    const hold = { arrived: createDeferred<void>(), release: createDeferred<void>() };
    fixture.requestHold = hold;
    const blocker = runReplaceableTelegramRequest(
      () => bot.api.sendMessage(-1001, "topic 5 preview", { message_thread_id: 5 }),
      { message_thread_id: 5 },
    );
    try {
      await hold.arrived.promise;
      stopping.update("topic 9 preview");
      const flushed = stopping.flush().catch(() => undefined);
      const stopped = stopping.stop();
      hold.release.resolve();
      await blocker;
      await flushed;
      await stopped;
      await vi.advanceTimersByTimeAsync(4_000);
      live.update("topic 7 preview");
      await live.flush();
      expect(
        fixture.requests
          .filter(({ method }) => method === "sendMessage")
          .map(({ fields }) => fields.text),
      ).toEqual(["topic 5 preview", "topic 9 preview", "topic 7 preview"]);
    } finally {
      hold.release.resolve();
      await live.stop();
    }
  });

  it("frees a topic's preview turn when its stream moves to a new message", async () => {
    const bot = limitedClient();
    const rotating = createTelegramDraftStream({
      api: bot.api,
      chatId: -1001,
      thread: { id: 9, scope: "forum" },
    });
    const live = createTelegramDraftStream({
      api: bot.api,
      chatId: -1001,
      thread: { id: 7, scope: "forum" },
    });
    try {
      await runReplaceableTelegramRequest(
        () => bot.api.sendMessage(-1001, "topic 5 preview", { message_thread_id: 5 }),
        { message_thread_id: 5 },
      );
      await vi.advanceTimersByTimeAsync(1_000);
      rotating.update("topic 9 preview");
      await rotating.flush();
      rotating.forceNewMessage();
      await vi.advanceTimersByTimeAsync(3_100);
      live.update("topic 7 preview");
      await live.flush();
      expect(
        fixture.requests
          .filter(({ method }) => method === "sendMessage")
          .map(({ fields }) => fields.text),
      ).toEqual(["topic 5 preview", "topic 7 preview"]);
    } finally {
      await rotating.stop();
      await live.stop();
    }
  });

  it("drops a queued preview that the stream discarded by moving to a new message", async () => {
    const bot = limitedClient();
    const queued = createDeferred<void>();
    bot.api.config.use((prev, method, payload, signal) => {
      if ((payload as { text?: unknown }).text === "discarded topic 9 preview") {
        queued.resolve();
      }
      return prev(method, payload, signal);
    });
    const rotating = createTelegramDraftStream({
      api: bot.api,
      chatId: -1001,
      thread: { id: 9, scope: "forum" },
    });
    const live = createTelegramDraftStream({
      api: bot.api,
      chatId: -1001,
      thread: { id: 7, scope: "forum" },
    });
    const hold = { arrived: createDeferred<void>(), release: createDeferred<void>() };
    fixture.requestHold = hold;
    const blocker = runReplaceableTelegramRequest(
      () => bot.api.sendMessage(-1001, "topic 5 preview", { message_thread_id: 5 }),
      { message_thread_id: 5 },
    );
    try {
      await hold.arrived.promise;
      rotating.update("discarded topic 9 preview");
      const flushed = rotating.flush().catch(() => undefined);
      await queued.promise;
      rotating.rotateToNewMessageDeferringDelete();
      hold.release.resolve();
      await blocker;
      await flushed;
      await vi.advanceTimersByTimeAsync(4_000);
      live.update("topic 7 preview");
      await live.flush();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        fixture.requests
          .filter(({ method }) => method === "sendMessage")
          .map(({ fields }) => fields.text),
      ).toEqual(["topic 5 preview", "topic 7 preview"]);
    } finally {
      hold.release.resolve();
      await rotating.stop();
      await live.stop();
    }
  });

  it("bounds a direct delete request with the control-call deadline", async () => {
    const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
    fixture.requestHold = held;
    const timer = global.setTimeout;
    let deadlineObserved = false;
    vi.spyOn(global, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if (delay === 15_000 && !deadlineObserved) {
        deadlineObserved = true;
        return timer(() => {
          void held.arrived.promise.then(() => callback(...args));
        }, 0);
      }
      return timer(callback, delay, ...args);
    });
    const deleting = deleteMessageTelegram("123", 7, { cfg: fixture.cfg, retry: { attempts: 1 } });
    try {
      await expect(deleting).rejects.toMatchObject({
        error: { message: "Telegram deletemessage timed out after 15000ms" },
      });
      expect(deadlineObserved).toBe(true);
      expect(fixture.requests.map(({ method }) => method)).toEqual(["deleteMessage"]);
    } finally {
      held.release.resolve();
      await Promise.allSettled([deleting]);
    }
  });
});

describe("telegram transport cache eviction over real sockets", () => {
  const fixture = useTelegramHttpFixture();
  const { sockets: liveSockets, requestSockets } = fixture;

  it("closes evicted and reset transports", async () => {
    resetTelegramClientOptionsCacheForTests();
    const ACCOUNTS = 70;
    const accounts = Object.fromEntries(
      Array.from({ length: ACCOUNTS }, (_, i) => [
        `acct-${i}`,
        { botToken: `10${i}:e2e-token-${i}`, apiRoot: fixture.cfg.channels.telegram.apiRoot },
      ]),
    );
    const cfg = { channels: { telegram: { accounts } } };
    const send = async (account: number) => {
      await editMessageTelegram("123", 1, "preview", { cfg, accountId: `acct-${account}` });
      const socket = requestSockets.get(`/bot10${account}:e2e-token-${account}`);
      if (!socket) {
        throw new Error(`Telegram socket for acct-${account} was not captured`);
      }
      return socket;
    };
    const sockets: Socket[] = [];
    for (let i = 0; i < ACCOUNTS; i += 1) {
      sockets.push(await send(i));
      if (i >= 64) {
        await vi.waitFor(() => expect(liveSockets).not.toContain(sockets[i - 64]), {
          timeout: 3000,
        });
      }
    }
    resetTelegramClientOptionsCacheForTests();
    await vi.waitFor(() => expect(liveSockets.size).toBe(0), { timeout: 3000 });
    expect(await send(6)).not.toBe(sockets[6]);
  });
});
