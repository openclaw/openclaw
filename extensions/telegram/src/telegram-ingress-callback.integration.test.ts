import type { ServerResponse } from "node:http";
import path from "node:path";
import type { Message } from "grammy/types";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { closeOpenClawStateDatabaseForTest } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  clearPluginInteractiveHandlers,
  registerPluginInteractiveHandler,
} from "openclaw/plugin-sdk/plugin-runtime";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import type { MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  closeOpenClawStateDatabaseAsync,
  useSessionStoreTempDirs,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { captureEnv } from "openclaw/plugin-sdk/test-env";
import { afterAll, expect, it, vi } from "vitest";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { createTelegramBot } from "./bot.js";
import { runTelegramChannelInboundEventWithHarness as runInbound } from "./bot.test-helpers.js";
import * as callbackAnswers from "./callback-query-answer-state.js";
import type { TelegramInteractiveHandlerContext } from "./interactive-dispatch.js";
import { installTelegramIngressQueueRuntime } from "./runtime-state.test-support.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramAccountThrottlersForTest,
} from "./runtime.test-support.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import { createTelegramTransportIngressMonitor } from "./telegram-ingress-drain-factory.js";
import { openTelegramIngressQueue } from "./telegram-ingress-spool.js";

const downstream = vi.hoisted(() =>
  vi.fn(async (_ctx: MsgContext) => ({
    queuedFinal: false,
    counts: { block: 0, final: 0, tool: 0 },
  })),
);
const resolveApproval = vi.hoisted(() => vi.fn());
const sessionDirs = useSessionStoreTempDirs(afterAll, "telegram-native-admission-");
const menuSyncs = vi.hoisted(() => new Set<Promise<void>>());
const fixture = useTelegramHttpFixture();

vi.mock("./bot-native-command-menu.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./bot-native-command-menu.js")>();
  return {
    ...actual,
    syncTelegramMenuCommands: (params: Parameters<typeof actual.syncTelegramMenuCommands>[0]) => {
      const pending = actual.syncTelegramMenuCommands(params);
      menuSyncs.add(pending);
      return pending;
    },
  };
});
vi.mock("openclaw/plugin-sdk/conversation-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/conversation-runtime")>()),
  readChannelAllowFromStore: vi.fn(async () => []),
}));

vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/approval-gateway-runtime")>()),
  resolveApprovalOverGateway: resolveApproval,
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  return {
    ...actual,
    runChannelInboundEvent: (params: Parameters<typeof actual.runChannelInboundEvent>[0]) =>
      runInbound(actual, params, ({ ctx }) => downstream(ctx)),
  };
});

const longCallbackText = `${"a".repeat(3997)}🦊 ${"b".repeat(3998)}\n\n${"c".repeat(1000)}`;
const longCallbackChunks = [`${"a".repeat(3997)}🦊`, "b".repeat(3998), "c".repeat(1000)];

it.each(
  (["reply", "editMessage"] as const).flatMap((operation) =>
    [
      { rejectSend: undefined, rejectCode: 503 },
      { rejectSend: 1, rejectCode: 503 },
      { rejectSend: 2, rejectCode: 503 },
      { rejectSend: 1, rejectCode: 403 },
      { rejectSend: 2, rejectCode: 403 },
    ]
      .map(({ rejectSend, rejectCode }) => ({
        operation,
        rejectSend,
        rejectCode,
        name: "long text",
        text: longCallbackText,
        expectedChunks: longCallbackChunks,
        empty: false,
        inPlace: false,
      }))
      .concat(
        [true, false].map((leading) => ({
          operation,
          rejectSend: undefined,
          rejectCode: 503,
          name: leading ? "leading blank chunk" : "trailing blank chunk",
          text: leading
            ? `${" ".repeat(4096)}${"A".repeat(100)}`
            : `${"A".repeat(100)}${" ".repeat(4096)}`,
          expectedChunks: ["A".repeat(100)],
          empty: false,
          inPlace: operation === "editMessage",
        })),
        {
          operation,
          rejectSend: undefined,
          rejectCode: 503,
          name: "blank text",
          text: " \n".repeat(3000),
          expectedChunks: [],
          empty: true,
          inPlace: false,
        },
      ),
  ),
)(
  "settles callback $operation with $name and next same-chat message (rejected send=$rejectSend, code=$rejectCode)",
  async ({ operation, rejectSend, rejectCode, text, expectedChunks, empty, inPlace }) => {
    downstream.mockClear();
    const stateDir = sessionDirs.make();
    const env = captureEnv(["OPENCLAW_STATE_DIR"]);
    process.env.OPENCLAW_STATE_DIR = stateDir;
    resetPluginStateStoreForTests({ closeDatabase: false });
    resetTelegramAccountThrottlersForTest();
    installTelegramIngressQueueRuntime(() => stateDir);
    clearPluginInteractiveHandlers();
    const handlerFinished = Promise.withResolvers<void>();
    const buttons = [[{ text: "Continue", callback_data: "oversized:continue" }]];
    registerPluginInteractiveHandler("oversized", {
      channel: "telegram",
      namespace: "oversized",
      handler: async (context) => {
        const { respond } = context as TelegramInteractiveHandlerContext;
        await respond[operation]({ text, buttons });
        handlerFinished.resolve();
        return { handled: true };
      },
    });
    let sendAttempts = 0;
    const rejectionDescription =
      rejectCode === 403 ? "Forbidden: bot was blocked by the user" : "Service Unavailable";
    fixture.handleRequest = (method, fields, response) => {
      if (method === "sendMessage" && ++sendAttempts === rejectSend) {
        response.writeHead(rejectCode);
        response.end(
          JSON.stringify({ ok: false, error_code: rejectCode, description: rejectionDescription }),
        );
        return true;
      }
      if (
        (method === "sendMessage" || method === "editMessageText") &&
        !String(fields.text).trim()
      ) {
        response.writeHead(400);
        response.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: message text is empty",
          }),
        );
        return true;
      }
      if (
        (method === "sendMessage" || method === "editMessageText") &&
        String(fields.text).trim().length > 4096
      ) {
        response.writeHead(400);
        response.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: message is too long",
          }),
        );
        return true;
      }
      return false;
    };
    let monitor: ReturnType<typeof createTelegramTransportIngressMonitor> | undefined;
    const runtimeErrors: unknown[] = [];
    try {
      const cfg: OpenClawConfig = {
        commands: { native: false, nativeSkills: false },
        channels: {
          telegram: {
            apiRoot: fixture.cfg.channels.telegram.apiRoot,
            dmPolicy: "open",
            allowFrom: ["*"],
          },
        },
        session: { store: path.join(stateDir, "sessions.json") },
      };
      setRuntimeConfigSnapshot(cfg);
      const bot = await createTelegramBot({
        buildContext: buildChannelInboundEventContext,
        token: "123456:loopback-token",
        botInfo: telegramBotInfoForTest,
        config: cfg,
        telegramTransport: { fetch, sourceFetch: fetch, close: async () => {} },
        runtime: { ...fixture.runtime, error: (error) => runtimeErrors.push(error) },
      });
      await Promise.all(menuSyncs);
      const makeMonitor = () =>
        createTelegramTransportIngressMonitor({
          stateDir,
          bot,
          accountId: "default",
          botInfo: telegramBotInfoForTest,
          pollIntervalMs: 10,
          onError: (error) => runtimeErrors.push(error),
        });
      monitor = makeMonitor();
      const chat = { id: 111, type: "private", first_name: "Ada" } as const;
      const actor = { id: 111, is_bot: false, first_name: "Ada" };
      const message = { message_id: 80, date: 1_736_380_800, chat, from: actor, text: "Choose" };
      const callback = {
        update_id: 1,
        callback_query: {
          id: "oversized-callback",
          chat_instance: "oversized-chat",
          from: actor,
          message,
          data: "oversized:choice",
        },
      };
      monitor.start();
      await monitor.admit(callback);
      await monitor.admit({
        update_id: 2,
        message: { ...message, message_id: 81, text: "Next message" },
      });
      await monitor.waitForIdle();
      await monitor.waitForDeferredClaims();
      const queue = openTelegramIngressQueue({ stateDir });
      if (rejectSend === 1 && rejectCode === 503) {
        expect(downstream).not.toHaveBeenCalled();
        expect(await queue.listPending({ limit: "all" })).toMatchObject([
          { attempts: 1 },
          { attempts: 0 },
        ]);
        expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
        // Wait for the real ingress backoff and account throttle to deliver the retry.
        await handlerFinished.promise;
        await monitor.waitForIdle();
        await monitor.waitForDeferredClaims();
      }
      if (rejectSend === 2 || empty || (rejectSend === 1 && rejectCode === 403)) {
        expect(downstream).toHaveBeenCalledOnce();
        const acceptedIndex = fixture.requests.findIndex(({ method }) => method === "sendMessage");
        expect(await queue.listFailed?.({ limit: "all" })).toEqual([
          expect.objectContaining({
            reason: empty
              ? "callback-message-rejected"
              : rejectSend === 1
                ? "recipient-unreachable"
                : "callback-partial-delivery",
            message: expect.stringContaining(
              empty
                ? "has no visible text"
                : rejectSend === 1
                  ? rejectionDescription
                  : `confirmed message IDs: ${acceptedIndex + 1};`,
            ),
          }),
        ]);
        expect((await queue.listFailed?.({ limit: "all" }))?.[0]?.message).toContain(
          empty ? "has no visible text" : rejectionDescription,
        );
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(fixture.requests.filter(({ method }) => method === "sendMessage")).toHaveLength(
          empty ? 0 : rejectSend === 1 ? 1 : 2,
        );
        expect(fixture.requests.some(({ method }) => method === "deleteMessage")).toBe(false);
        if (empty) {
          expect(fixture.requests.some(({ method }) => method === "editMessageText")).toBe(false);
        }
        await monitor.stop();
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
        monitor = makeMonitor();
        monitor.start();
        expect(await monitor.admit(callback)).toMatchObject({
          kind: "durable",
          queueResult: { kind: "failed" },
        });
        await monitor.admit({
          update_id: 3,
          message: { ...message, message_id: 82, text: "After restart" },
        });
        await monitor.waitForIdle();
        await monitor.waitForDeferredClaims();
        expect(downstream).toHaveBeenCalledTimes(2);
        expect(fixture.requests.filter(({ method }) => method === "sendMessage")).toHaveLength(
          empty ? 0 : rejectSend === 1 ? 1 : 2,
        );
        return;
      }
      if (rejectSend === undefined) {
        expect(runtimeErrors).toEqual([]);
      }
      expect(downstream).toHaveBeenCalledOnce();
      const attempts = fixture.requests.filter(({ method }) => method === "sendMessage");
      const sends = rejectSend === 1 ? attempts.slice(1) : attempts;
      if (inPlace) {
        expect(sends).toEqual([]);
        expect(fixture.requests.filter(({ method }) => method === "editMessageText")).toMatchObject(
          [{ fields: { chat_id: chat.id, message_id: message.message_id, text } }],
        );
        expect(fixture.requests.some(({ method }) => method === "deleteMessage")).toBe(false);
      } else {
        expect(sends.map(({ fields }) => fields.text)).toEqual(expectedChunks);
        expect(sends.every(({ fields }) => String(fields.text).length <= 4096)).toBe(true);
        expect(sends.slice(0, -1).every(({ fields }) => fields.reply_markup === undefined)).toBe(
          true,
        );
        expect(sends.at(-1)?.fields.reply_markup).toEqual({ inline_keyboard: buttons });
      }
      if (operation === "editMessage" && !inPlace) {
        const deletionIndex = fixture.requests.findIndex(
          ({ method, fields }) =>
            method === "deleteMessage" &&
            fields.chat_id === chat.id &&
            fields.message_id === message.message_id,
        );
        expect(deletionIndex).toBeGreaterThan(
          fixture.requests.findLastIndex(({ method }) => method === "sendMessage"),
        );
      }
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
      await monitor.admit(callback);
      await monitor.waitForIdle();
      expect(fixture.requests.filter(({ method }) => method === "sendMessage")).toEqual(attempts);
      expect(downstream).toHaveBeenCalledOnce();
    } finally {
      await monitor?.stop();
      await Promise.all(menuSyncs);
      menuSyncs.clear();
      clearPluginInteractiveHandlers();
      clearRuntimeConfigSnapshot();
      clearTelegramRuntimeForTest();
      resetTelegramAccountThrottlersForTest();
      resetPluginStateStoreForTests({ closeDatabase: false });
      env.restore();
    }
  },
);

it.each(["none", "middleware", "handler"] as const)(
  "answers a callback during a native menu request with %s ACK recovery",
  async (recovery) => {
    downstream.mockClear();
    const stateDir = sessionDirs.make();
    const env = captureEnv(["OPENCLAW_STATE_DIR"]);
    process.env.OPENCLAW_STATE_DIR = stateDir;
    resetPluginStateStoreForTests({ closeDatabase: false });
    resetTelegramAccountThrottlersForTest();
    installTelegramIngressQueueRuntime(() => stateDir);

    const waitFor = (assertion: () => void) => vi.waitFor(assertion, { interval: 10 });
    const callbackRequests = () =>
      fixture.requests.filter(({ method }) => method === "answerCallbackQuery");
    const runtimeErrors: unknown[] = [];
    const actor = { id: 111, is_bot: false, first_name: "Ada" };
    const chat = { id: 111, type: "private", first_name: "Ada" } as const;
    let menu: Message.TextMessage | undefined;
    let heldMenuResponse: ServerResponse | undefined;
    const heldAnswerResponses: ServerResponse[] = [];
    let releaseAnswers = recovery === "none";
    const sendResult = (response: ServerResponse, result: unknown) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, result }));
    };
    const failAnswer = (response: ServerResponse) => {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error_code: 503, description: "ACK unavailable" }));
    };
    const releaseHeldAnswers = () => {
      releaseAnswers = true;
      for (const response of heldAnswerResponses.splice(0)) {
        sendResult(response, true);
      }
    };
    fixture.handleRequest = (method, payload, response) => {
      if (method === "answerCallbackQuery" && !releaseAnswers) {
        const answerCount = callbackRequests().length;
        if (recovery === "middleware" && answerCount === 1) {
          failAnswer(response);
        } else {
          heldAnswerResponses.push(response);
        }
        return true;
      }
      if (method === "sendMessage" && payload.reply_markup) {
        menu = {
          message_id: 80,
          date: 1_736_380_800,
          chat,
          from: telegramBotInfoForTest,
          text: String(payload.text),
          reply_markup: payload.reply_markup as Message.TextMessage["reply_markup"],
        };
        heldMenuResponse = response;
        return true;
      }
      sendResult(response, true);
      return true;
    };
    const apiRoot = fixture.cfg.channels.telegram.apiRoot;
    const telegramTransport = { fetch, sourceFetch: fetch, close: async () => {} };
    let monitor: ReturnType<typeof createTelegramTransportIngressMonitor> | undefined;
    const handlerAnswerRead = Promise.withResolvers<void>();
    const getHandlerAnswer = callbackAnswers.getTelegramCallbackQueryAnswerPromise;
    const readHandlerAnswer = vi
      .spyOn(callbackAnswers, "getTelegramCallbackQueryAnswerPromise")
      .mockImplementation((ctx) => {
        const answer = getHandlerAnswer(ctx);
        handlerAnswerRead.resolve();
        return answer;
      });
    try {
      const cfg: OpenClawConfig = {
        commands: { native: true, nativeSkills: false },
        channels: { telegram: { apiRoot, dmPolicy: "open", allowFrom: ["*"] } },
        session: { store: path.join(stateDir, "sessions.json") },
      };
      setRuntimeConfigSnapshot(cfg);
      const bot = await createTelegramBot({
        buildContext: buildChannelInboundEventContext,
        token: "123456:loopback-token",
        botInfo: telegramBotInfoForTest,
        config: cfg,
        telegramTransport,
        runtime: { ...fixture.runtime, error: (error) => runtimeErrors.push(error) },
      });
      const answerRequests = vi.spyOn(bot.api, "answerCallbackQuery");
      const expectAdmissionConsumed = () => {
        expect(
          callbackAnswers.takeTelegramCallbackQueryAdmissionAnswer(bot, "native-menu-callback"),
        ).toBeUndefined();
      };
      monitor = createTelegramTransportIngressMonitor({
        stateDir,
        bot,
        accountId: "default",
        botInfo: telegramBotInfoForTest,
        pollIntervalMs: 10,
        onError: (error) => runtimeErrors.push(error),
      });
      const queue = openTelegramIngressQueue({ stateDir });
      monitor.start();
      await monitor.admit({
        update_id: 1,
        message: {
          message_id: 1,
          date: 1_736_380_800,
          chat,
          from: actor,
          text: "/usage",
          entities: [{ type: "bot_command", offset: 0, length: 6 }],
        },
      });
      await vi.waitFor(
        () => expect(menu, `native menu not sent: ${runtimeErrors.join("; ")}`).toBeDefined(),
        { timeout: 5_000, interval: 10 },
      );
      expect(await queue.listClaims()).toHaveLength(1);
      expect(downstream).not.toHaveBeenCalled();
      const button = menu?.reply_markup?.inline_keyboard
        .flat()
        .find((entry) => "callback_data" in entry && entry.callback_data === "tgcmd:/usage off");
      expect(button).toBeDefined();
      const callbackUpdate = {
        update_id: 2,
        callback_query: {
          id: "native-menu-callback",
          chat_instance: "native-menu-chat",
          from: actor,
          message: menu,
          data: button && "callback_data" in button ? button.callback_data : undefined,
        },
      };
      const settleDuplicates = async () => {
        await monitor!.admit(callbackUpdate);
        await monitor!.admit(callbackUpdate);
        releaseHeldAnswers();
        await Promise.allSettled(answerRequests.mock.results.map((result) => result.value));
      };
      await monitor.admit(callbackUpdate);
      await vi.waitFor(() => expect(callbackRequests()).toHaveLength(1), {
        timeout: 1_000,
        interval: 10,
      });
      expect(await queue.listClaims()).toHaveLength(1);
      expect(await queue.listPending({ limit: "all" })).toHaveLength(1);
      expect(downstream).not.toHaveBeenCalled();
      if (recovery !== "none") {
        if (recovery === "middleware") {
          const firstAnswer = answerRequests.mock.results[0]?.value;
          expect(firstAnswer).toBeDefined();
          await expect(firstAnswer).rejects.toThrow("ACK unavailable");
        }
        expect(heldMenuResponse).toBeDefined();
        sendResult(heldMenuResponse!, menu);
        heldMenuResponse = undefined;
        await handlerAnswerRead.promise;
        if (recovery === "handler") {
          const firstResponse = heldAnswerResponses.shift();
          expect(firstResponse).toBeDefined();
          failAnswer(firstResponse!);
        }
        await waitFor(() => expect(answerRequests).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(heldAnswerResponses).toHaveLength(1));
        await settleDuplicates();
        expect(callbackRequests()).toHaveLength(2);
        expectAdmissionConsumed();
      }
      if (heldMenuResponse) {
        sendResult(heldMenuResponse, menu);
        heldMenuResponse = undefined;
      }
      await monitor.waitForIdle();
      expect(downstream).toHaveBeenCalledOnce();

      const completedAnswerCount = callbackRequests().length;
      releaseAnswers = false;
      await monitor.admit(callbackUpdate);
      await waitFor(() => expect(heldAnswerResponses).toHaveLength(1));
      await settleDuplicates();
      await monitor.waitForIdle();
      expect(callbackRequests()).toHaveLength(completedAnswerCount + 1);
      expect(downstream).toHaveBeenCalledOnce();
      expectAdmissionConsumed();
    } finally {
      releaseAnswers = true;
      for (const response of heldAnswerResponses) {
        if (!response.writableEnded) {
          sendResult(response, true);
        }
      }
      if (heldMenuResponse && !heldMenuResponse.writableEnded) {
        sendResult(heldMenuResponse, menu);
      }
      await monitor?.waitForIdle();
      await monitor?.stop();
      await Promise.all(menuSyncs);
      menuSyncs.clear();
      readHandlerAnswer.mockRestore();
      clearRuntimeConfigSnapshot();
      clearTelegramRuntimeForTest();
      resetTelegramAccountThrottlersForTest();
      resetPluginStateStoreForTests({ closeDatabase: false });
      env.restore();
    }
    expect(runtimeErrors).toEqual([]);
    expect(downstream).toHaveBeenCalledOnce();
  },
);

it("lets the next approval tap run during a restart notice and fails each tap once its notice is delivered", async () => {
  const stateDir = sessionDirs.make();
  const env = captureEnv(["OPENCLAW_STATE_DIR"]);
  process.env.OPENCLAW_STATE_DIR = stateDir;
  resetPluginStateStoreForTests({ closeDatabase: false });
  resetTelegramAccountThrottlersForTest();
  installTelegramIngressQueueRuntime(() => stateDir);
  resolveApproval.mockReset().mockRejectedValue(
    Object.assign(new Error("This session is unavailable until the Gateway restarts."), {
      gatewayCode: "UNAVAILABLE",
      details: { code: "SESSION_RESTART_REQUIRED" },
    }),
  );
  let heldSend: ServerResponse | undefined;
  fixture.handleRequest = (method, _fields, response) => {
    if (method !== "sendMessage" || heldSend) {
      return false;
    }
    heldSend = response;
    return true;
  };
  let monitor: ReturnType<typeof createTelegramTransportIngressMonitor> | undefined;
  try {
    const cfg: OpenClawConfig = {
      commands: { native: false, nativeSkills: false, allowFrom: { telegram: ["999"] } },
      channels: {
        telegram: {
          apiRoot: fixture.cfg.channels.telegram.apiRoot,
          botToken: "123456:loopback-token",
          dmPolicy: "allowlist",
          allowFrom: ["111"],
          execApprovals: { enabled: true, approvers: ["111"] },
        },
      },
      session: { store: path.join(stateDir, "sessions.json") },
    };
    setRuntimeConfigSnapshot(cfg);
    const bot = await createTelegramBot({
      buildContext: buildChannelInboundEventContext,
      token: "123456:loopback-token",
      botInfo: telegramBotInfoForTest,
      config: cfg,
      telegramTransport: { fetch, sourceFetch: fetch, close: async () => {} },
      runtime: fixture.runtime,
    });
    await Promise.all(menuSyncs);
    monitor = createTelegramTransportIngressMonitor({
      stateDir,
      bot,
      accountId: "default",
      botInfo: telegramBotInfoForTest,
      pollIntervalMs: 10,
    });
    monitor.start();
    for (const [index, data] of ["tga1:e:o:req-1", "tga1:e:d:req-1"].entries()) {
      await monitor.admit({
        update_id: index + 1,
        callback_query: {
          id: `restart-required-${index}`,
          chat_instance: "restart-required",
          from: { id: 111, is_bot: false, first_name: "Ada" },
          data,
          message: {
            message_id: 80,
            date: 1_736_380_800,
            chat: { id: 111, type: "private", first_name: "Ada" },
            from: telegramBotInfoForTest,
            text: "Approval required.",
          },
        },
      });
    }
    await vi.waitFor(() => expect(heldSend).toBeDefined(), { timeout: 5_000, interval: 10 });
    await vi.waitFor(() => expect(resolveApproval).toHaveBeenCalledTimes(2), {
      timeout: 5_000,
      interval: 10,
    });
    expect(resolveApproval.mock.calls.map(([request]) => request.decision)).toEqual([
      "allow-once",
      "deny",
    ]);
    const queue = openTelegramIngressQueue({ stateDir });
    expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);

    heldSend?.end(JSON.stringify({ ok: true, result: { message_id: 81 } }));
    await monitor.waitForIdle();
    await monitor.waitForDeferredClaims();
    expect(await queue.listPending({ limit: "all" })).toEqual([]);
    expect(await queue.listFailed?.({ limit: "all" })).toMatchObject([
      { reason: "session-restart-required" },
      { reason: "session-restart-required" },
    ]);
    const notice = {
      chat_id: 111,
      text: expect.stringMatching(/Restart the Gateway, then tap the button again/),
    };
    expect(
      fixture.requests.filter(({ method }) => method === "sendMessage").map(({ fields }) => fields),
    ).toMatchObject([notice, notice]);
  } finally {
    if (heldSend && !heldSend.writableEnded) {
      heldSend.end(JSON.stringify({ ok: true, result: { message_id: 81 } }));
    }
    await monitor?.stop();
    await Promise.all(menuSyncs);
    menuSyncs.clear();
    clearRuntimeConfigSnapshot();
    clearTelegramRuntimeForTest();
    resetTelegramAccountThrottlersForTest();
    resetPluginStateStoreForTests({ closeDatabase: false });
    env.restore();
  }
});
