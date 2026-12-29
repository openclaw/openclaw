import { Api, HttpError } from "grammy";
import { createTypingCallbacks } from "openclaw/plugin-sdk/channel-outbound";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  getOrCreateAccountThrottler,
  releaseAccountThrottler,
  runReplaceableTelegramRequest,
} from "./account-throttler.js";
import { handleTelegramAction } from "./action-runtime.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { buildTelegramMessageContextForTest } from "./bot-message-context.test-harness.js";
import { resolveDispatchTelegramContext } from "./bot-message-dispatch-context.js";
import { asTelegramClientFetch } from "./client-fetch.js";
import { sendTypingTelegram } from "./send-actions.js";
import { createTelegramRequestWithDiag } from "./send-context.js";
import { editForumTopicTelegram, renameForumTopicTelegram } from "./send-forum-topics.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";

const logs = vi.hoisted(() => ({ apiError: vi.fn(), httpWarning: vi.fn() }));
const safeFailure = 'network request failed transport={"code":"ECONNRESET","syscall":"read"}';
const privateText = "https://example.test/bot-private-token request body";
const transportError = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error(privateText), {
      code: "ECONNRESET",
      syscall: "read",
      address: "private-host",
    }),
  });

vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "telegram/api"
        ? { ...logger, error: logs.apiError }
        : subsystem === "telegram/diagnostic" || subsystem === "telegram/reactions"
          ? { ...logger, warn: logs.httpWarning }
          : logger;
    },
  };
});

beforeEach(() => {
  vi.stubEnv("OPENCLAW_DIAGNOSTICS", "");
  logs.apiError.mockClear();
  logs.httpWarning.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("Telegram reaction diagnostics", () => {
  const fixture = useTelegramHttpFixture();

  it("logs only the failure category once for a rejected reaction", async () => {
    fixture.rejections.push({ error_code: 403, description: privateText });
    const result = await handleTelegramAction(
      { action: "react", chatId: "123", messageId: 456, emoji: "👍" },
      { channels: { telegram: { ...fixture.cfg.channels.telegram, reactionLevel: "minimal" } } },
      { conversationReadOrigin: "direct-operator" },
    );
    expect(result.details).toMatchObject({ ok: false, reason: "permission_denied" });
    expect(logs.apiError).toHaveBeenCalledExactlyOnceWith(
      "telegram reaction failed: permission_denied",
    );
    expect(logs.httpWarning).not.toHaveBeenCalled();
  });
});

it.each(["unsafe-fields", "no-fields"])("redacts %s request data", async (kind) => {
  const cause =
    kind === "unsafe-fields"
      ? {
          code: privateText,
          syscall: privateText,
          cause: { code: "UND_ERR_SOCKET", syscall: "connect" },
        }
      : new Error(privateText);
  const error = new HttpError(privateText, cause);
  const logger = kind === "unsafe-fields" ? vi.fn() : logs.apiError;
  await expect(
    withTelegramApiErrorLogging({
      operation: "sendMessage",
      fn: () => Promise.reject(error),
      ...(kind === "unsafe-fields" ? { runtime: { error: logger } } : {}),
    }),
  ).rejects.toBe(error);
  const suffix =
    kind === "unsafe-fields" ? ' transport={"code":"UND_ERR_SOCKET","syscall":"connect"}' : "";
  expect(logger).toHaveBeenCalledExactlyOnceWith(
    `telegram sendMessage failed: network request failed${suffix}`,
  );
});

it.each([
  [true, true, true, true, false, true],
  [true, true, false, true, false, true],
  [true, false, true, true, false, true],
  [false, true, true, true, true, false],
  [false, true, false, true, false, false],
  [false, false, true, true, false, false],
  [true, undefined, true, false, true, false],
  [true, undefined, false, false, false, false],
] as const)(
  "routes failure logs (diagnostics=%s, API logging=%s, predicate=%s, HTTP=%s)",
  async (diagnostics, useApiErrorLogging, shouldLog, httpError, apiRecord, httpRecord) => {
    const error = httpError
      ? new HttpError(privateText, transportError())
      : new Error("expected API rejection");
    const request = createTelegramRequestWithDiag({
      cfg: { diagnostics: { flags: diagnostics ? ["telegram.http"] : [] } },
      useApiErrorLogging,
      retry: { attempts: 1 },
    });
    await expect(
      request(() => Promise.reject(error), "sendMessage", { shouldLog: () => shouldLog }),
    ).rejects.toBe(error);

    expect([logs.apiError.mock.calls, logs.httpWarning.mock.calls]).toEqual([
      apiRecord
        ? [[`telegram sendMessage failed: ${httpError ? safeFailure : "expected API rejection"}`]]
        : [],
      httpRecord ? [[`telegram http error (sendMessage): ${safeFailure}`]] : [],
    ]);
  },
);

const refusal = (error_code: number, description: string, retry_after?: number) =>
  new Response(JSON.stringify({ ok: false, error_code, description, parameters: { retry_after } }));

it.each(["edit", "rename", "icon"] as const)(
  "accepts an unchanged forum topic through %s without logging an error",
  async (entry) => {
    const fetch = vi.fn(async () => refusal(400, "Bad Request: TOPIC_NOT_MODIFIED"));
    const token = "123:unchanged-topic";
    const opts = {
      cfg: { channels: { telegram: { botToken: token } } },
      api: new Api(token, { fetch: asTelegramClientFetch(fetch) }),
    };
    const update =
      entry === "icon"
        ? { iconCustomEmojiId: "123" }
        : { name: "Existing topic", ...(entry === "edit" ? { iconCustomEmojiId: "123" } : {}) };
    const result =
      entry === "rename"
        ? renameForumTopicTelegram("-100123", 77, " Existing topic ", opts)
        : editForumTopicTelegram("-100123", 77, { ...opts, ...update });

    await expect(result).resolves.toEqual({
      ok: true,
      chatId: "-100123",
      messageThreadId: 77,
      ...update,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(logs.apiError).not.toHaveBeenCalled();
  },
);

it.each(["TOPIC_ID_INVALID", "not enough rights to manage topics"])(
  "preserves and logs forum topic failures: %s",
  async (reason) => {
    const token = "123:rejected-topic";
    const opts = {
      cfg: { channels: { telegram: { botToken: token } } },
      api: new Api(token, {
        fetch: asTelegramClientFetch(async () => refusal(400, `Bad Request: ${reason}`)),
      }),
    };

    await expect(
      editForumTopicTelegram("-100123", 77, { ...opts, name: "Existing topic" }),
    ).rejects.toMatchObject({ error_code: 400, description: `Bad Request: ${reason}` });
    expect(logs.apiError).toHaveBeenCalledExactlyOnceWith(
      `telegram editForumTopic failed: Call to 'editForumTopic' failed! (400: Bad Request: ${reason})`,
    );
  },
);

it("preserves and logs a non-400 Telegram refusal with the unchanged topic marker", async () => {
  const token = "123:non-400-topic";
  const description = "Bad Request: TOPIC_NOT_MODIFIED";
  const fetch = vi.fn(async () => refusal(403, description));

  await expect(
    editForumTopicTelegram("-100123", 77, {
      cfg: { channels: { telegram: { botToken: token } } },
      api: new Api(token, { fetch: asTelegramClientFetch(fetch) }),
      name: "Existing topic",
    }),
  ).rejects.toMatchObject({ error_code: 403, description });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(logs.apiError).toHaveBeenCalledExactlyOnceWith(
    "telegram editForumTopic failed: Call to 'editForumTopic' failed! (403: Bad Request: TOPIC_NOT_MODIFIED)",
  );
});

it("preserves and logs a local error shaped like an unchanged Telegram topic refusal", async () => {
  const token = "123:local-topic-error";
  const description = "Bad Request: TOPIC_NOT_MODIFIED";
  const error = Object.assign(new Error(description), { error_code: 400, description });
  const edit = vi.fn(async () => {
    throw error;
  });
  const api = new Api(token);
  api.config.use(edit);

  await expect(
    editForumTopicTelegram("-100123", 77, {
      cfg: { channels: { telegram: { botToken: token } } },
      api,
      name: "Existing topic",
    }),
  ).rejects.toBe(error);
  expect(edit).toHaveBeenCalledTimes(1);
  expect(logs.apiError).toHaveBeenCalledExactlyOnceWith(
    "telegram editForumTopic failed: Bad Request: TOPIC_NOT_MODIFIED",
  );
});

const typingContext = async (api: Api, token: string) => {
  const { chatActions } = getOrCreateAccountThrottler(token);
  const context = await buildTelegramMessageContextForTest({
    message: { chat: { id: 42, type: "private" } },
    sendChatActionHandler: {
      ...chatActions,
      sendChatAction: (chatId, action, threadParams) =>
        chatActions.sendChatAction(chatId, action, threadParams, () =>
          api.sendChatAction(chatId, action, threadParams),
        ),
    },
  });
  assert(context);
  return context;
};

it.each([false, true])(
  "keeps typing alive through a local cooldown (recovered topic=%s)",
  async (recoveredTopic) => {
    const token = `123:cooldown-${recoveredTopic}`;
    const fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    const api = new Api(token, { fetch: asTelegramClientFetch(fetch) });
    api.config.use(
      getOrCreateAccountThrottler(
        token,
        () => (prev, method, payload, signal) => prev(method, payload, signal),
      ).transformer,
    );
    let context = await typingContext(api, token);
    if (recoveredTopic) {
      context.ctxPayload.MessageThreadId = 77;
      context = await resolveDispatchTelegramContext({
        context: { ...context, threadSpec: { scope: "forum", id: 1 } },
      });
    }
    vi.useFakeTimers();
    onTestFinished(async () => {
      vi.useRealTimers();
      await releaseAccountThrottler(token);
    });
    for (let attempt = 0; attempt < 6; attempt++) {
      await expect(context.sendTyping()).rejects.toBeInstanceOf(HttpError);
      if (attempt < 5) {
        vi.setSystemTime(Date.now() + 300_000);
      }
    }
    expect(logs.apiError).toHaveBeenCalledTimes(6);
    logs.apiError.mockClear();
    fetch.mockImplementation(async () => Response.json({ ok: true, result: true }));
    const onStartError = vi.fn();
    const typing = createTypingCallbacks({
      start: context.sendTyping,
      onStartError,
      keepaliveIntervalMs: 4_000,
      maxConsecutiveFailures: 5,
      maxDurationMs: 0,
    });
    onTestFinished(() => typing.onCleanup?.());
    await typing.onReplyStart();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(logs.apiError).not.toHaveBeenCalled();
    expect(onStartError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetch.mock.calls.length).toBeGreaterThan(6);
    const lastPayload = JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body));
    expect(lastPayload).toMatchObject({
      chat_id: 42,
      action: "typing",
      ...(recoveredTopic ? { message_thread_id: 77 } : {}),
    });
    expect(logs.apiError).not.toHaveBeenCalled();
    expect(onStartError).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "sendChatAction",
    "inbound",
    async (api: Api, token: string) => (await typingContext(api, token)).sendTyping,
  ],
  [
    "sendChatAction",
    "recovered topic",
    async (api: Api, token: string) => {
      const context = await typingContext(api, token);
      context.ctxPayload.MessageThreadId = 77;
      const forumGeneral = { ...context, threadSpec: { scope: "forum" as const, id: 1 } };
      return (await resolveDispatchTelegramContext({ context: forumGeneral })).sendTyping;
    },
  ],
  [
    "typing",
    "outbound",
    async (api: Api, token: string) => () =>
      sendTypingTelegram("42", {
        cfg: { channels: { telegram: { botToken: token } } },
        api,
        retry: { attempts: 1 },
      }),
  ],
] as const)(
  "logs %s failures from Telegram but not %s typing a flood wait held back",
  async (operation, entry, createSendTyping) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const token = `123:typing-${entry.replace(" ", "-")}`;
    onTestFinished(async () => {
      vi.useRealTimers();
      await releaseAccountThrottler(token);
    });
    const replies = [
      refusal(429, "Too Many Requests: retry after 30", 30),
      refusal(429, "Too Many Requests: retry after 5", 5),
      refusal(400, "Bad Request: chat not found"),
    ];
    const methods: string[] = [];
    const api = new Api(token, {
      fetch: asTelegramClientFetch(async (input: unknown) => {
        methods.push(String(input).slice(String(input).lastIndexOf("/") + 1));
        return replies.shift()!;
      }),
    });
    api.config.use(
      getOrCreateAccountThrottler(
        token,
        () => (prev, method, payload, signal) => prev(method, payload, signal),
      ).transformer,
    );
    const sendTyping = await createSendTyping(api, token);

    await expect(
      runReplaceableTelegramRequest(() => api.editMessageText(42, 7, "preview")),
    ).rejects.toMatchObject({ error_code: 429 });
    await expect(sendTyping()).rejects.toMatchObject({ error_code: 429 });
    vi.setSystemTime(Date.now() + 31_000);
    await expect(sendTyping()).rejects.toMatchObject({ error_code: 429 });
    vi.setSystemTime(Date.now() + 31_000);
    await expect(sendTyping()).rejects.toMatchObject({ error_code: 400 });

    expect(methods).toEqual(["editMessageText", "sendChatAction", "sendChatAction"]);
    expect(logs.apiError.mock.calls).toEqual([
      [
        `telegram ${operation} failed: Call to 'sendChatAction' failed! (429: Too Many Requests: retry after 5)`,
      ],
      [
        `telegram ${operation} failed: Call to 'sendChatAction' failed! (400: Bad Request: chat not found)`,
      ],
    ]);
  },
);

it("logs a final the flood wait kept from Telegram past the delivery budget", async () => {
  const token = "123:final-over-budget";
  onTestFinished(async () => {
    await releaseAccountThrottler(token);
  });
  const methods: string[] = [];
  const api = new Api(token, {
    fetch: asTelegramClientFetch(async (input: unknown) => {
      methods.push(String(input).slice(String(input).lastIndexOf("/") + 1));
      return refusal(429, "Too Many Requests: retry after 600", 600);
    }),
  });
  api.config.use(
    getOrCreateAccountThrottler(
      token,
      () => (prev, method, payload, signal) => prev(method, payload, signal),
    ).transformer,
  );

  await expect(
    runReplaceableTelegramRequest(() => api.editMessageText(42, 7, "preview")),
  ).rejects.toMatchObject({ error_code: 429 });
  await expect(
    withTelegramApiErrorLogging({
      operation: "sendMessage",
      fn: () => api.sendMessage(42, "final"),
    }),
  ).rejects.toMatchObject({ error_code: 429 });

  expect(methods).toEqual(["editMessageText"]);
  expect(logs.apiError.mock.calls).toEqual([
    [
      "telegram sendMessage failed: Call to 'sendMessage' failed! (429: Too Many Requests: retry after 600 (flood wait exceeds delivery budget; request not sent))",
    ],
  ]);
});
