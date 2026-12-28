import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildPluginBindingApprovalCustomId } from "openclaw/plugin-sdk/conversation-runtime";
import { expectDefined as requireValue } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clearPluginInteractiveHandlers,
  registerPluginInteractiveHandler,
} from "openclaw/plugin-sdk/plugin-runtime";
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { readReplyInputLane } from "openclaw/plugin-sdk/reply-reference";
import type { GetReplyOptions, MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createConfiguredAcpTopicBinding,
  createConfiguredBindingRoute,
} from "./bot-native-command-dispatch.test-support.js";
import { recordTelegramUpdateReceivedAt } from "./bot-processing-outcome.js";
import { makeTelegramConfig } from "./bot.config.test-support.js";
import {
  makeCallbackRetryContext,
  makePrivateTextContext,
  telegramBotInfoForTest,
} from "./bot.create-telegram-bot.test-support.js";
import {
  createTelegramCallbackContext,
  makeTelegramKeyedStoreTestMock,
  runTelegramTestMiddlewareChain,
  type TelegramTestContext as TelegramMiddlewareTestContext,
} from "./bot.test-helpers.js";
import type { TelegramBotOptions } from "./bot.types.js";
import { buildTelegramOpaqueCallbackData } from "./native-command-callback-data.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import type { TelegramRuntime } from "./runtime.types.js";

vi.mock("openclaw/plugin-sdk/conversation-runtime", { spy: true });
vi.mock("openclaw/plugin-sdk/conversation-binding-runtime", { spy: true });

const harness = await import("./bot.create-telegram-bot.test-harness.js");
const debounce = await import("openclaw/plugin-sdk/channel-inbound-debounce");
const pluginStateTestRuntime = await import("openclaw/plugin-sdk/plugin-state-test-runtime");
const conversationRuntime = await import("openclaw/plugin-sdk/conversation-runtime");
const bindingRuntime = await import("openclaw/plugin-sdk/conversation-binding-runtime");
const telegramMediaResolver = await import("./bot/delivery.resolve-media.js");
const tempStateDirs: string[] = [];
let previousStateDir: string | undefined;
const {
  answerCallbackQuerySpy,
  commandSpy,
  editMessageReplyMarkupSpy,
  editMessageTextSpy,
  getLoadConfigMock,
  getOnHandler,
  getReadChannelAllowFromStoreMock,
  getUpsertChannelPairingRequestMock,
  middlewareUseSpy,
  onSpy,
  replySpy,
  sendMessageSpy,
  telegramBotDepsForTest,
  throttlerSpy,
} = harness;
type BuildModelsProviderDataMock = ReturnType<
  typeof vi.fn<NonNullable<typeof telegramBotDepsForTest.buildModelsProviderData>>
>;
const providerAuth = await import("openclaw/plugin-sdk/provider-auth-login-flow-runtime");
const messageDispatchDedupe = await import("./message-dispatch-dedupe.js");
const { createTelegramBotCore: createTelegramBotBase } = await import("./bot-core.js");
const {
  recordTelegramMessageProcessingResult,
  runWithTelegramSpooledReplayUpdate,
  TelegramSpooledReplayProcessingError,
} = await import("./bot-processing-outcome.js");
const {
  clearTelegramRuntimeForTest,
  resetTelegramAccountThrottlersForTest,
  resetTelegramTopicNameCacheForTest,
} = await import("./runtime.test-support.js");
const { setTelegramRuntime } = await import("./runtime.js");
let createTelegramBot: (opts: TelegramBotOptions) => ReturnType<typeof createTelegramBotBase>;

function createTelegramBotTestStateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "openclaw-telegram-bot-"));
  tempStateDirs.push(dir);
  return dir;
}

const loadConfig = getLoadConfigMock();
const readChannelAllowFromStore = getReadChannelAllowFromStoreMock();
const upsertChannelPairingRequest = getUpsertChannelPairingRequestMock();

const ORIGINAL_TZ = process.env.TZ;
const TELEGRAM_TEST_TIMINGS = {
  mediaGroupFlushMs: 20,
  textFragmentGapMs: 30,
} as const;
const INBOUND_DEBOUNCE_MS = 4321;
let forumCacheChatId = -1_008_000_000_000;

function nextForumCacheChatId(): number {
  forumCacheChatId += 1;
  return forumCacheChatId;
}

type TelegramMessageHandler = (ctx: TelegramMiddlewareTestContext) => Promise<void>;

function configureOpenDm(
  params: {
    debounceMs?: number;
    userTimezone?: string;
  } = {},
): void {
  loadConfig.mockReturnValue({
    agents: params.userTimezone ? { defaults: { userTimezone: params.userTimezone } } : undefined,
    messages: { inbound: { debounceMs: params.debounceMs ?? 0 } },
    channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
  });
}

function configureNativeGroupStop(allowFrom: string[] = ["42"]): void {
  loadConfig.mockReturnValue({
    commands: { native: true, allowFrom: { telegram: allowFrom } },
    messages: { inbound: { byChannel: { telegram: 3000 } } },
    channels: {
      telegram: {
        groupPolicy: "open",
        groups: { "*": { requireMention: false } },
      },
    },
  });
}

function getTelegramHandler(name: "message" | "callback_query"): TelegramMessageHandler {
  return requireValue(getOnHandler(name) as TelegramMessageHandler | undefined, `${name} handler`);
}

const getMessageHandler = () => getTelegramHandler("message");
const getCallbackHandler = () => getTelegramHandler("callback_query");

function takeLatestTimerCallback(delayMs: number): () => void {
  const setTimeoutMock = vi.mocked(globalThis.setTimeout);
  const callIndex = setTimeoutMock.mock.calls.findLastIndex((call) => call[1] === delayMs);
  expect(callIndex).toBeGreaterThanOrEqual(0);
  clearTimeout(setTimeoutMock.mock.results[callIndex]?.value as ReturnType<typeof setTimeout>);
  return requireValue(
    setTimeoutMock.mock.calls[callIndex]?.[0] as (() => void) | undefined,
    `timer callback for ${delayMs}ms`,
  );
}

async function dispatchPrivateText(
  messageHandler: TelegramMessageHandler,
  params: Parameters<typeof makePrivateTextContext>[0],
): Promise<void> {
  await runTelegramMiddlewareChain({
    ctx: makePrivateTextContext(params),
    finalHandler: messageHandler,
  });
}

async function dispatchSpooledPrivateText(
  messageHandler: TelegramMessageHandler,
  params: Parameters<typeof makePrivateTextContext>[0] & {
    updateId: number;
    replayUpdate?: "id" | "full";
  },
  lifecycle?: Parameters<typeof runWithTelegramSpooledReplayUpdate>[2],
) {
  const ctx = makePrivateTextContext(params);
  const update = ctx.update ?? {};
  const replayUpdate =
    params.replayUpdate === "full" ? Object.assign({}, update, { message: ctx.message }) : update;
  return await runWithTelegramSpooledReplayUpdate(
    replayUpdate,
    async () => {
      await runTelegramMiddlewareChain({ ctx, finalHandler: messageHandler });
    },
    lifecycle,
  );
}

function writeSavedPhoto() {
  const photoPath = path.join(
    requireValue(process.env.OPENCLAW_STATE_DIR, "test state directory"),
    "stop-photo.png",
  );
  writeFileSync(photoPath, "photo");
  return {
    id: "stop-photo",
    fileUniqueId: "stop-photo-unique",
    path: photoPath,
    size: 5,
    contentType: "image/png",
    kind: "image" as const,
    savedAt: 1736380800000,
  };
}

async function createBufferedReplayPair(firstMessageId: number) {
  const handler = getMessageHandler();
  const replay = (messageId: number, text: string) =>
    dispatchSpooledPrivateText(handler, {
      updateId: messageId,
      messageId,
      text,
      date: 1736380800 + messageId,
    });
  const first = await replay(firstMessageId, "first buffered message");
  const second = await replay(firstMessageId + 1, "second buffered message");
  return [
    requireValue(first.deferredWork, "first buffered replay participant"),
    requireValue(second.deferredWork, "second buffered replay participant"),
  ] as const;
}

function installTelegramTopicStateForTest(): void {
  resetTelegramTopicNameCacheForTest();
  setTelegramPluginStateRuntimeForTests();
}

async function dispatchSpooledNativeStop(
  params: Omit<Parameters<typeof dispatchSpooledPrivateText>[1], "text" | "replayUpdate"> & {
    match?: string;
  },
) {
  const { match = "", ...messageParams } = params;
  const stopHandler = requireValue(
    commandSpy.mock.calls.find((call) => call[0] === "stop")?.[1] as
      | TelegramMessageHandler
      | undefined,
    "registered native stop handler",
  );
  return await dispatchSpooledPrivateText(
    async (ctx) => await stopHandler({ ...ctx, me: telegramBotInfoForTest, match }),
    {
      ...messageParams,
      text: match ? `/stop ${match}` : "/stop",
      replayUpdate: "full",
      message: {
        ...messageParams.message,
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      },
    },
  );
}

async function setupUpdateOffsetTracker(params: { lastUpdateId: number }) {
  const onUpdateId = vi.fn<(updateId: number) => void | Promise<void>>();
  await createTelegramBot({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    updateOffset: { lastUpdateId: params.lastUpdateId, onUpdateId },
  });
  return {
    onUpdateId,
    run: (ctx: Record<string, unknown>, finalNext: () => Promise<void>) =>
      runTelegramTestMiddlewareChain(middlewareUseSpy, ctx, async () => finalNext()),
  };
}

async function runTelegramMiddlewareChain(params: {
  ctx: TelegramMiddlewareTestContext;
  finalHandler: (ctx: TelegramMiddlewareTestContext) => Promise<void>;
}): Promise<void> {
  await runTelegramTestMiddlewareChain(middlewareUseSpy, params.ctx, params.finalHandler);
}

async function withTelegramSpooledReplayUpdate<T>(
  update: object,
  fn: () => Promise<T>,
): Promise<T> {
  return (await runWithTelegramSpooledReplayUpdate(update, fn)).value;
}

async function flushTelegramTestMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function makeGenericCallbackContext(params: { id: string; updateId?: number }) {
  const data = "skip nightly build tonight";
  return createTelegramCallbackContext({
    id: params.id,
    data,
    update: params.updateId === undefined ? undefined : { update_id: params.updateId },
    message: {
      reply_markup: { inline_keyboard: [[{ text: "Skip tonight", callback_data: data }]] },
    },
  });
}

async function expectBlockedContentExcluded(params: { edited: boolean }) {
  loadConfig.mockReturnValue(
    makeTelegramConfig({ dmPolicy: "allowlist", allowFrom: ["123456789"] }),
  );
  const chat = { id: 1234, type: "private" };
  await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
  const blocked = makePrivateTextContext({
    text: "unauthorized secret",
    messageId: 411,
    from: { id: 999999, username: "notallowed" },
    message: { chat, ...(params.edited ? { edit_date: 1736380810 } : {}) },
    downloadable: true,
  });
  if (params.edited) {
    const { message, ...ctx } = blocked;
    await getOnHandler("edited_message")({ ...ctx, editedMessage: message });
  } else {
    await getMessageHandler()(blocked);
  }
  expect(replySpy).not.toHaveBeenCalled();
  await getMessageHandler()(
    makePrivateTextContext({
      text: "authorized follow-up",
      messageId: 412,
      date: 1736380860,
      from: { id: 123456789, username: "allowed" },
      message: { chat },
      downloadable: true,
    }),
  );
  expect(replySpy).toHaveBeenCalledTimes(1);
  expect(replySpy.mock.calls.at(0)?.[0].ChannelStructuredContext).toBeUndefined();
  expect(sendMessageSpy).not.toHaveBeenCalled();
}

describe("createTelegramBot", () => {
  beforeAll(() => {
    process.env.TZ = "UTC";
  });
  afterAll(() => {
    if (ORIGINAL_TZ === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = ORIGINAL_TZ;
    }
  });
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    pluginStateTestRuntime.resetPluginStateStoreForTests();
    clearPluginInteractiveHandlers();
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    for (const dir of tempStateDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  beforeEach(async () => {
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = createTelegramBotTestStateDir();
    clearPluginInteractiveHandlers();
    resetTelegramAccountThrottlersForTest();
    throttlerSpy.mockReset();
    createTelegramBot = (opts) =>
      createTelegramBotBase({
        botInfo: telegramBotInfoForTest,
        ...opts,
      });
    pluginStateTestRuntime.resetPluginStateStoreForTests({ closeDatabase: false });
  });

  it("acknowledges callbacks before waiting for their chat's active message handler", async () => {
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const callbackHandler = vi.fn(async () => {});
    const message = runTelegramMiddlewareChain({
      ctx: makePrivateTextContext({ updateId: 1, messageId: 1, chatId: 7, text: "first" }),
      finalHandler: async () => {
        started.resolve();
        await release.promise;
      },
    });
    const runs = [message];

    try {
      await started.promise;
      const callback = runTelegramMiddlewareChain({
        ctx: createTelegramCallbackContext({
          id: "queued-callback",
          data: "ordinary-action",
          updateId: 2,
          message: { chat: { id: 7, type: "private" } },
        }),
        finalHandler: callbackHandler,
      });
      runs.push(callback);
      await runTelegramMiddlewareChain({
        ctx: makePrivateTextContext({ updateId: 3, messageId: 3, chatId: 8, text: "other chat" }),
        finalHandler: async () => {},
      });

      expect(answerCallbackQuerySpy).toHaveBeenCalledExactlyOnceWith("queued-callback");
      expect(callbackHandler).not.toHaveBeenCalled();
      release.resolve();
      await Promise.all(runs);
      expect(callbackHandler).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await Promise.allSettled(runs);
    }
  });

  it.each([
    { name: "keeps registry failures retryable", optionIds: [0], preparesRegistry: true },
    { name: "skips the registry for vote retraction", optionIds: [], preparesRegistry: false },
  ])("poll preparation $name", async ({ optionIds, preparesRegistry }) => {
    const readError = new Error("poll registry unavailable");
    const lookup = vi.fn(async () => {
      throw readError;
    });
    const openKeyedStoreV2: TelegramRuntime["state"]["openKeyedStoreV2"] = <T>() =>
      makeTelegramKeyedStoreTestMock<T>({ lookup });
    setTelegramRuntime({
      state: { openKeyedStoreV2 },
      channel: { inbound: { ingress: createPluginRuntimeMock().channel.inbound.ingress } },
    } as TelegramRuntime);
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const update = {
      update_id: 41,
      poll_answer: {
        poll_id: "poll-retry",
        option_ids: optionIds,
        user: { id: 9, first_name: "Ada" },
      },
    };

    const reachedHandlers = vi.fn();
    try {
      const run = () =>
        runTelegramTestMiddlewareChain(middlewareUseSpy, { update }, reachedHandlers);
      if (preparesRegistry) {
        await expect(runWithTelegramSpooledReplayUpdate(update, run)).rejects.toMatchObject({
          name: TelegramSpooledReplayProcessingError.name,
          cause: readError,
        });
      } else {
        await run();
        expect(lookup).not.toHaveBeenCalled();
        expect(reachedHandlers).toHaveBeenCalledOnce();
      }
    } finally {
      clearTelegramRuntimeForTest();
    }
  });

  it("preserves same-chat reply order when a debounced run is still active", async () => {
    configureOpenDm({ debounceMs: INBOUND_DEBOUNCE_MS, userTimezone: "UTC" });

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const startedBodies: string[] = [];
    const firstRunStarted = createDeferred<void>();
    const firstRunGate = createDeferred<void>();
    const sourceWork: Promise<unknown>[] = [];

    replySpy.mockImplementation(async (ctx: MsgContext, opts?: GetReplyOptions) => {
      await opts?.onReplyStart?.();
      const body = ctx.Body ?? "";
      startedBodies.push(body);
      if (body.includes("first")) {
        firstRunStarted.resolve();
        await firstRunGate.promise;
      }
      return { text: `reply:${body}` };
    });

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();

      const first = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 101,
        messageId: 101,
        text: "first",
        replayUpdate: "full",
      });
      sourceWork.push(requireValue(first.deferredWork, "first source participant").task);

      takeLatestTimerCallback(INBOUND_DEBOUNCE_MS)();

      await firstRunStarted.promise;
      expect(startedBodies).toHaveLength(1);
      expect(startedBodies[0]).toContain("first");

      const second = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 102,
        messageId: 102,
        text: "second",
        date: 1736380801,
        replayUpdate: "full",
      });
      sourceWork.push(requireValue(second.deferredWork, "second source participant").task);

      takeLatestTimerCallback(INBOUND_DEBOUNCE_MS)();
      await Promise.resolve();

      expect(startedBodies).toHaveLength(1);
      expect(sendMessageSpy).not.toHaveBeenCalled();

      firstRunGate.resolve();

      await Promise.all(sourceWork);
      expect(startedBodies).toHaveLength(2);
      expect(sendMessageSpy).toHaveBeenCalledTimes(2);

      expect(startedBodies[0]).toContain("first");
      expect(startedBodies[1]).toContain("second");
      const sentBodies = sendMessageSpy.mock.calls.map((call) => String(call[1]));
      expect(sentBodies[0]).toContain("first");
      expect(sentBodies[1]).toContain("second");
    } finally {
      firstRunGate.resolve();
      await Promise.allSettled(sourceWork);
      setTimeoutSpy.mockRestore();
    }
  });

  it("applies committed Telegram debounce changes only when new input arrives", async () => {
    const initialConfig: OpenClawConfig = {
      messages: { inbound: { byChannel: { telegram: 1000 } } },
      channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
    };
    loadConfig.mockReturnValue(initialConfig);
    setRuntimeConfigSnapshot(initialConfig, initialConfig);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    const sourceWork: Promise<unknown>[] = [];

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      const first = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 511,
        messageId: 511,
        text: "before delay change",
        replayUpdate: "full",
      });
      const firstParticipant = requireValue(first.deferredWork, "first source participant");
      sourceWork.push(firstParticipant.task);
      await vi.advanceTimersByTimeAsync(100);
      const shorterConfig: OpenClawConfig = {
        ...initialConfig,
        messages: { inbound: { byChannel: { telegram: 500 } } },
      };
      loadConfig.mockReturnValue(shorterConfig);
      setRuntimeConfigSnapshot(shorterConfig, shorterConfig);
      await vi.advanceTimersByTimeAsync(899);
      expect(replySpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(firstParticipant.task).resolves.toEqual({ kind: "completed" });
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual(["before delay change"]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["511"]);

      const second = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 512,
        messageId: 512,
        text: "new batch",
        replayUpdate: "full",
      });
      sourceWork.push(requireValue(second.deferredWork, "second source participant").task);
      await vi.advanceTimersByTimeAsync(100);
      const longerConfig: OpenClawConfig = {
        ...initialConfig,
        messages: { inbound: { byChannel: { telegram: 1500 } } },
      };
      loadConfig.mockReturnValue(longerConfig);
      setRuntimeConfigSnapshot(longerConfig, longerConfig);
      const third = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 513,
        messageId: 513,
        text: "extends batch",
        replayUpdate: "full",
      });
      sourceWork.push(requireValue(third.deferredWork, "third source participant").task);
      await vi.advanceTimersByTimeAsync(1499);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual(["before delay change"]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(Promise.all(sourceWork)).resolves.toEqual([
        { kind: "completed" },
        { kind: "completed" },
        { kind: "completed" },
      ]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
        "before delay change",
        "new batch\nextends batch",
      ]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["511", "513"]);
    } finally {
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.all(sourceWork);
      vi.useRealTimers();
      clearRuntimeConfigSnapshot();
    }
  });

  it("assembles a default short-long-short burst despite intervening message IDs", async () => {
    loadConfig.mockReturnValue({
      agents: { defaults: { userTimezone: "UTC" } },
      channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(1736380800000);
    replySpy.mockResolvedValue(undefined);

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      const short = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 301,
        messageId: 301,
        text: "A".repeat(611),
        replayUpdate: "full",
      });
      await vi.advanceTimersByTimeAsync(283);
      const long = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 302,
        messageId: 302,
        text: "B".repeat(4065),
        date: 1736380801,
        replayUpdate: "full",
      });
      await vi.advanceTimersByTimeAsync(1400);
      const continuation = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 303,
        messageId: 305,
        text: "C".repeat(3354),
        date: 1736380802,
        replayUpdate: "full",
      });

      await vi.advanceTimersByTimeAsync(2703);
      await expect(
        Promise.all([
          requireValue(short.deferredWork, "short source participant").task,
          requireValue(long.deferredWork, "long source participant").task,
          requireValue(continuation.deferredWork, "continuation source participant").task,
        ]),
      ).resolves.toEqual([{ kind: "completed" }, { kind: "completed" }, { kind: "completed" }]);

      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
        "A".repeat(611) + "\n" + "B".repeat(4065) + "C".repeat(3354),
      ]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["305"]);
      expect(
        replySpy.mock.calls.map(([ctx]) => ctx.SessionTranscriptContext?.beforeTimestampMs),
      ).toEqual([1736380800000]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.Timestamp)).toEqual([1736380802000]);

      const next = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 304,
        messageId: 306,
        text: "next independent message",
        replayUpdate: "full",
      });
      await vi.advanceTimersByTimeAsync(3000);
      await expect(
        requireValue(next.deferredWork, "next source participant").task,
      ).resolves.toEqual({
        kind: "completed",
      });
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
        "A".repeat(611) + "\n" + "B".repeat(4065) + "C".repeat(3354),
        "next independent message",
      ]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["305", "306"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets /stop@openclaw_bot bypass and cancel pending same-chat inbound debounce", async () => {
    const stopText = "/stop@openclaw_bot";
    configureOpenDm({ debounceMs: INBOUND_DEBOUNCE_MS, userTimezone: "UTC" });

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const startedBodies: string[] = [];
    let reusedWork: Promise<unknown> | undefined;
    replySpy.mockImplementation(async (ctx: MsgContext, opts?: GetReplyOptions) => {
      await opts?.onReplyStart?.();
      const body = ctx.Body ?? "";
      startedBodies.push(body);
      return { text: `reply:${body}` };
    });

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      await dispatchPrivateText(messageHandler, { updateId: 101, messageId: 101, text: "first" });
      const flushFirst = takeLatestTimerCallback(INBOUND_DEBOUNCE_MS);
      await dispatchPrivateText(messageHandler, {
        updateId: 102,
        messageId: 102,
        text: stopText,
        date: 1736380801,
      });

      expect(startedBodies).toHaveLength(1);
      expect(startedBodies[0]).toContain("stop");

      flushFirst();
      await Promise.resolve();
      expect(startedBodies).toHaveLength(1);
      expect(sendMessageSpy.mock.calls.map((call) => String(call[1])).join("\n")).not.toContain(
        "reply:first",
      );

      const reused = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 103,
        messageId: 101,
        text: "first",
        replayUpdate: "full",
      });
      reusedWork = requireValue(reused.deferredWork, "reused source participant").task;
      takeLatestTimerCallback(INBOUND_DEBOUNCE_MS)();
      await reusedWork;
      expect(startedBodies).toHaveLength(2);
      expect(startedBodies[1]).toContain("first");
    } finally {
      await Promise.allSettled([reusedWork]);
      setTimeoutSpy.mockRestore();
    }
  });

  it("unauthorized native group stop leaves the sender's pending fragment intact", async () => {
    installTelegramTopicStateForTest();
    const chatId = nextForumCacheChatId();
    const topic = {
      chat: { id: chatId, type: "supergroup", title: "OpenClaw Ops", is_forum: true },
      message_thread_id: 99,
      is_topic_message: true,
    };
    configureNativeGroupStop(["99"]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    let sourceWork: Promise<unknown> | undefined;

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const pending = await dispatchSpooledPrivateText(getMessageHandler(), {
        updateId: 411,
        messageId: 411,
        text: "U".repeat(4065),
        message: topic,
        replayUpdate: "full",
      });
      const participant = requireValue(pending.deferredWork, "pending source participant");
      sourceWork = participant.task;
      await vi.advanceTimersByTimeAsync(100);

      await dispatchSpooledNativeStop({ updateId: 412, messageId: 412, message: topic });

      expect(sendMessageSpy).not.toHaveBeenCalled();
      expect(replySpy).not.toHaveBeenCalled();
      expect(participant.isSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(3000);
      await expect(participant.task).resolves.toEqual({ kind: "completed" });
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual(["U".repeat(4065)]);
      expect(replySpy.mock.calls[0]?.[0]).toMatchObject({
        MessageSid: "411",
        SenderId: "42",
        MessageThreadId: 99,
      });
    } finally {
      await vi.advanceTimersByTimeAsync(3000);
      await sourceWork;
      vi.useRealTimers();
      clearTelegramRuntimeForTest();
      resetTelegramTopicNameCacheForTest();
    }
  });

  it.each([
    { scope: "another sender", senderId: 43, threadId: 99 },
    { scope: "another topic", senderId: 42, threadId: 100 },
  ])("native stop preserves a pending fragment from $scope", async ({ senderId, threadId }) => {
    installTelegramTopicStateForTest();
    const chatId = nextForumCacheChatId();
    const chat = { id: chatId, type: "supergroup", title: "OpenClaw Ops", is_forum: true };
    configureNativeGroupStop();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    const sourceWork: Promise<unknown>[] = [];

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const target = await dispatchSpooledPrivateText(getMessageHandler(), {
        updateId: 419,
        messageId: 419,
        text: "T".repeat(4065),
        message: { chat, message_thread_id: 99, is_topic_message: true },
        replayUpdate: "full",
      });
      const targetParticipant = requireValue(target.deferredWork, "stop target participant");
      sourceWork.push(targetParticipant.task);
      const pending = await dispatchSpooledPrivateText(getMessageHandler(), {
        updateId: 421,
        messageId: 421,
        from: { id: senderId, first_name: "Pending sender" },
        text: "P".repeat(4065),
        message: { chat, message_thread_id: threadId, is_topic_message: true },
        replayUpdate: "full",
      });
      const participant = requireValue(pending.deferredWork, "other source participant");
      sourceWork.push(participant.task);
      await vi.advanceTimersByTimeAsync(100);

      await dispatchSpooledNativeStop({
        updateId: 422,
        messageId: 422,
        message: { chat, message_thread_id: 99, is_topic_message: true },
      });

      expect(replySpy.mock.calls[0]?.[0]).toMatchObject({
        CommandSource: "native",
        CommandAuthorized: true,
        MessageSid: "422",
        SenderId: "42",
        MessageThreadId: 99,
      });
      expect(targetParticipant.isSettled()).toBe(true);
      await expect(targetParticipant.task).resolves.toEqual({ kind: "skipped" });
      expect(participant.isSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(3000);
      await expect(participant.task).resolves.toEqual({ kind: "completed" });
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual(["/stop", "P".repeat(4065)]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["422", "421"]);
      expect(replySpy.mock.calls[1]?.[0]).toMatchObject({
        SenderId: String(senderId),
        MessageThreadId: threadId,
      });
    } finally {
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.all(sourceWork);
      vi.useRealTimers();
      clearTelegramRuntimeForTest();
      resetTelegramTopicNameCacheForTest();
    }
  });

  it("does not cancel prior input for native stop with unsupported arguments", async () => {
    loadConfig.mockReturnValue({
      commands: { native: true, allowFrom: { telegram: ["42"] } },
      messages: { inbound: { byChannel: { telegram: 3000 } } },
      channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    let sourceWork: Promise<unknown> | undefined;

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const pending = await dispatchSpooledPrivateText(getMessageHandler(), {
        updateId: 431,
        messageId: 431,
        text: "Q".repeat(4065),
        replayUpdate: "full",
      });
      const participant = requireValue(pending.deferredWork, "pending source participant");
      sourceWork = participant.task;
      await vi.advanceTimersByTimeAsync(100);

      await dispatchSpooledNativeStop({
        updateId: 432,
        messageId: 432,
        match: "later",
      });

      expect(replySpy.mock.calls.find(([ctx]) => ctx.MessageSid === "432")?.[0]).toMatchObject({
        CommandSource: "native",
        CommandAuthorized: true,
        CommandBody: "/stop later",
        MessageSid: "432",
      });
      await expect(participant.task).resolves.toEqual({ kind: "completed" });
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
        "Q".repeat(4065),
        "/stop later",
      ]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["431", "432"]);
    } finally {
      await vi.advanceTimersByTimeAsync(3000);
      await sourceWork;
      vi.useRealTimers();
    }
  });

  it("stop cancels ordinary and forwarded batches queued behind an active turn", async () => {
    configureOpenDm({ debounceMs: 3000, userTimezone: "UTC" });
    const attachmentPath = path.join(
      requireValue(process.env.OPENCLAW_STATE_DIR, "test state directory"),
      "caption.txt",
    );
    writeFileSync(attachmentPath, "attachment");
    const resolveMedia = vi.spyOn(telegramMediaResolver, "resolveMedia");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const earlierStarted = createDeferred<void>();
    const releaseEarlier = createDeferred<void>();
    let earlierWork: Promise<unknown> | undefined;
    replySpy.mockImplementation(async (ctx: MsgContext) => {
      if (ctx.MessageSid === "440") {
        earlierStarted.resolve();
        await releaseEarlier.promise;
      }
      return undefined;
    });
    const sourceWork: Promise<unknown>[] = [];

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      const earlier = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 440,
        messageId: 440,
        text: "earlier active message",
        replayUpdate: "full",
      });
      earlierWork = requireValue(earlier.deferredWork, "earlier source participant").task;
      await vi.advanceTimersByTimeAsync(3000);
      await earlierStarted.promise;
      const ordinary = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 441,
        messageId: 441,
        text: "A".repeat(611),
        replayUpdate: "full",
      });
      const ordinaryParticipant = requireValue(
        ordinary.deferredWork,
        "ordinary source participant",
      );
      sourceWork.push(ordinaryParticipant.task);
      const forwarded = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 442,
        messageId: 442,
        text: "F".repeat(611),
        message: {
          forward_origin: { type: "hidden_user", date: 1736380700, sender_user_name: "A" },
        },
        replayUpdate: "full",
      });
      const forwardedParticipant = requireValue(
        forwarded.deferredWork,
        "forwarded source participant",
      );
      sourceWork.push(forwardedParticipant.task);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["440"]);

      resolveMedia.mockResolvedValueOnce({
        id: "caption-fixture",
        fileUniqueId: "caption-document-unique",
        path: attachmentPath,
        size: 10,
        contentType: "text/plain",
        kind: "document",
        savedAt: 1736380800000,
      });
      await dispatchPrivateText(messageHandler, {
        updateId: 443,
        messageId: 443,
        text: "",
        message: {
          text: undefined,
          caption: "/stop",
          document: {
            file_id: "caption-document",
            file_unique_id: "caption-document-unique",
            file_name: "caption.txt",
            mime_type: "text/plain",
          },
        },
      });

      expect(ordinaryParticipant.isSettled()).toBe(true);
      expect(forwardedParticipant.isSettled()).toBe(true);
      await expect(Promise.all(sourceWork)).resolves.toEqual([
        { kind: "skipped" },
        { kind: "skipped" },
      ]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["440", "443"]);
      releaseEarlier.resolve();
      await expect(earlierWork).resolves.toEqual({ kind: "completed" });
      await vi.advanceTimersByTimeAsync(3000);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["440", "443"]);
    } finally {
      releaseEarlier.resolve();
      await earlierWork;
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.all(sourceWork);
      vi.useRealTimers();
      resolveMedia.mockRestore();
    }
  });

  it("stop answers newer messages once and in order, and keeps them recoverable", async () => {
    configureOpenDm({ debounceMs: 3000, userTimezone: "UTC" });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      const send = async (id: number, text: string) => {
        const sent = await dispatchSpooledPrivateText(messageHandler, {
          updateId: id,
          messageId: id,
          text,
          replayUpdate: "full",
        });
        return requireValue(sent.deferredWork, `source participant ${id}`);
      };
      const older = await send(451, "older");
      const newer = [await send(453, "first newer"), await send(454, "last newer")];
      await dispatchPrivateText(messageHandler, { updateId: 452, messageId: 452, text: "/stop" });

      await expect(older.task).resolves.toEqual({ kind: "skipped" });
      expect(newer.map((participant) => participant.isSettled())).toEqual([false, false]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.CommandCancelledQueuedCount)).toEqual([1]);

      await vi.advanceTimersByTimeAsync(10_000);
      await expect(Promise.all(newer.map(({ task }) => task))).resolves.toEqual(
        newer.map(() => ({ kind: "completed" })),
      );
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
        "/stop",
        "first newer\nlast newer",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: "cancels the rest of a split message",
      next: { messageId: 462, date: 1736380800 },
      answered: ["470"],
      cancelled: 2,
    },
    {
      name: "answers a question sent right after a typed stop",
      next: { messageId: 463, date: 1736380800 },
      answered: ["470", "463"],
      cancelled: 1,
    },
  ])("stop after a long message $name", async ({ next, answered, cancelled }) => {
    configureOpenDm({ debounceMs: 3000, userTimezone: "UTC" });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      await dispatchPrivateText(messageHandler, {
        updateId: 461,
        messageId: 461,
        text: "A".repeat(4090),
      });
      await dispatchPrivateText(messageHandler, { updateId: 463, text: "next text", ...next });
      await dispatchPrivateText(messageHandler, { updateId: 462, messageId: 470, text: "/stop" });
      await vi.advanceTimersByTimeAsync(10_000);

      await vi.waitFor(
        () => expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(answered),
        { timeout: 10_000 },
      );
      expect(replySpy.mock.calls[0]?.[0].CommandCancelledQueuedCount).toBe(cancelled);
    } finally {
      vi.useRealTimers();
    }
  });

  it("known limit: a newer message can start before a slow captioned stop, which stays recoverable", async () => {
    configureOpenDm({ debounceMs: 3000, userTimezone: "UTC" });
    const downloading = createDeferred<void>();
    const download = createDeferred<ReturnType<typeof writeSavedPhoto>>();
    using resolveMedia = vi.spyOn(telegramMediaResolver, "resolveMedia");
    resolveMedia.mockImplementation(async ({ ctx }) => {
      if (!ctx.message?.photo) {
        return null;
      }
      downloading.resolve();
      return await download.promise;
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockImplementation(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      await opts?.turnAdoptionLifecycle?.onAdopted();
      return undefined;
    });
    const events: string[] = [];
    const lifecycle = (name: string) => ({
      abortSignal: new AbortController().signal,
      onAdopted: async () => {
        events.push(name);
      },
      onDeferred: () => {},
      onAbandoned: () => {},
    });
    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      await dispatchSpooledPrivateText(
        messageHandler,
        { updateId: 482, messageId: 482, text: "newer", replayUpdate: "full" },
        lifecycle("newer adopted"),
      );
      const stop = dispatchSpooledPrivateText(
        messageHandler,
        {
          updateId: 481,
          messageId: 481,
          text: "",
          replayUpdate: "full",
          message: {
            text: undefined,
            caption: "/stop",
            photo: [{ file_id: "stop", file_unique_id: "stop", width: 1, height: 1 }],
          },
        },
        lifecycle("stop adopted"),
      );
      await downloading.promise;
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(events).toEqual(["newer adopted"]), { timeout: 10_000 });

      download.resolve(writeSavedPhoto());
      void stop.then(() => events.push("stop returned"));
      await vi.waitFor(
        () => expect(events).toEqual(["newer adopted", "stop adopted", "stop returned"]),
        { timeout: 10_000 },
      );
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["482", "481"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop keeps an album together when it arrives between its photos", async () => {
    configureOpenDm({ debounceMs: 3000, userTimezone: "UTC" });
    const resolveMedia = vi
      .spyOn(telegramMediaResolver, "resolveMedia")
      .mockResolvedValue(writeSavedPhoto());
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      const sendPhoto = (id: number) =>
        dispatchPrivateText(messageHandler, {
          updateId: id,
          messageId: id,
          text: "",
          message: {
            text: undefined,
            media_group_id: "album",
            photo: [
              { file_id: `photo-${id}`, file_unique_id: `unique-${id}`, width: 1, height: 1 },
            ],
          },
        });
      await sendPhoto(471);
      await sendPhoto(473);
      await dispatchPrivateText(messageHandler, { updateId: 472, messageId: 472, text: "/stop" });
      await vi.advanceTimersByTimeAsync(10_000);

      const albums = () => replySpy.mock.calls.filter(([ctx]) => ctx.MessageSid !== "472");
      await vi.waitFor(() => expect(albums()).toHaveLength(1), { timeout: 10_000 });
      expect(albums()[0]?.[0].media).toHaveLength(2);
      expect(replySpy.mock.calls[0]?.[0].CommandCancelledQueuedCount).toBeUndefined();
    } finally {
      vi.useRealTimers();
      resolveMedia.mockRestore();
    }
  });

  it("native stop cancels pending input before configured binding preparation finishes", async () => {
    installTelegramTopicStateForTest();
    const topic = {
      chat: { id: -1001234567890, type: "supergroup", title: "Bound topic", is_forum: true },
      message_thread_id: 42,
      is_topic_message: true,
    };
    configureNativeGroupStop();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    const preparationStarted = createDeferred<void>();
    const releasePreparation = createDeferred<void>();
    let sourceWork: Promise<unknown> | undefined;
    let stopDispatch: ReturnType<typeof dispatchSpooledNativeStop> | undefined;
    const bindingRoute = vi.spyOn(bindingRuntime, "resolveConfiguredBindingRoute");
    const bindingReady = vi.spyOn(conversationRuntime, "ensureConfiguredBindingRouteReady");

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const pending = await dispatchSpooledPrivateText(getMessageHandler(), {
        updateId: 451,
        messageId: 451,
        text: "H".repeat(4065),
        message: topic,
        replayUpdate: "full",
      });
      const participant = requireValue(pending.deferredWork, "pending source participant");
      sourceWork = participant.task;
      bindingRoute.mockImplementation(({ route }) =>
        createConfiguredBindingRoute(
          route,
          createConfiguredAcpTopicBinding("agent:main:acp:binding:telegram:default:held"),
        ),
      );
      bindingReady.mockImplementationOnce(async () => {
        preparationStarted.resolve();
        await releasePreparation.promise;
        return { ok: false, error: "binding unavailable" };
      });

      stopDispatch = dispatchSpooledNativeStop({ updateId: 452, messageId: 452, message: topic });
      await preparationStarted.promise;

      expect(participant.isSettled()).toBe(true);
      await expect(participant.task).resolves.toEqual({ kind: "skipped" });
      await vi.advanceTimersByTimeAsync(3000);
      expect(replySpy).not.toHaveBeenCalled();
      releasePreparation.resolve();
      await stopDispatch;
      expect(sendMessageSpy).not.toHaveBeenCalled();
    } finally {
      releasePreparation.resolve();
      await stopDispatch;
      bindingRoute.mockRestore();
      bindingReady.mockRestore();
      await vi.advanceTimersByTimeAsync(3000);
      await sourceWork;
      vi.useRealTimers();
      clearTelegramRuntimeForTest();
      resetTelegramTopicNameCacheForTest();
    }
  });

  it("keeps separate text-batch replay settlements isolated when the next batch fails", async () => {
    configureOpenDm({ debounceMs: 300, userTimezone: "UTC" });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const secondDispatchError = new Error("next batch failed before adoption");
    replySpy.mockResolvedValueOnce(undefined).mockRejectedValueOnce(secondDispatchError);
    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      const first = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 213,
        messageId: 213,
        text: "A".repeat(4050),
        replayUpdate: "full",
      });
      await vi.advanceTimersByTimeAsync(1500);
      const firstParticipant = requireValue(first.deferredWork, "first batch participant");
      await expect(firstParticipant.task).resolves.toEqual({ kind: "completed" });
      const second = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 214,
        messageId: 215,
        text: "next message",
        replayUpdate: "full",
      });
      await vi.advanceTimersByTimeAsync(300);
      const secondParticipant = requireValue(second.deferredWork, "second batch participant");
      expect(secondParticipant).not.toBe(firstParticipant);
      await expect(secondParticipant.task).resolves.toEqual({
        kind: "failed-retryable",
        error: secondDispatchError,
      });
      await expect(firstParticipant.task).resolves.toEqual({ kind: "completed" });
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
        "A".repeat(4050),
        "next message",
      ]);
      expect(replySpy.mock.calls.map(([ctx]) => ctx.MessageSid)).toEqual(["213", "215"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries deferred adoption after durable commit fails without settling buffered participants", async () => {
    configureOpenDm({ debounceMs: INBOUND_DEBOUNCE_MS, userTimezone: "UTC" });

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const queuedLifecycleReady = createDeferred<GetReplyOptions["turnAdoptionLifecycle"]>();
    const commitError = new Error("durable dispatch commit failed");
    const commitSpy = vi
      .spyOn(messageDispatchDedupe, "commitTelegramMessageDispatchReplay")
      .mockRejectedValueOnce(commitError);
    replySpy.mockImplementationOnce(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      opts?.turnAdoptionLifecycle?.onDeferred?.();
      queuedLifecycleReady.resolve(opts?.turnAdoptionLifecycle);
      return undefined;
    });

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const [firstParticipant, secondParticipant] = await createBufferedReplayPair(221);
      let firstSettled = false;
      let secondSettled = false;
      void firstParticipant.task.then(() => {
        firstSettled = true;
      });
      void secondParticipant.task.then(() => {
        secondSettled = true;
      });

      takeLatestTimerCallback(INBOUND_DEBOUNCE_MS)();
      const queuedLifecycle = await queuedLifecycleReady.promise;
      expect(queuedLifecycle?.onAdopted).toEqual(expect.any(Function));

      await expect(queuedLifecycle?.onAdopted?.()).rejects.toBe(commitError);
      await flushTelegramTestMicrotasks();
      expect(firstSettled).toBe(false);
      expect(secondSettled).toBe(false);

      await queuedLifecycle?.onAdopted?.();
      await expect(Promise.all([firstParticipant.task, secondParticipant.task])).resolves.toEqual([
        { kind: "completed" },
        { kind: "completed" },
      ]);
      expect(commitSpy).toHaveBeenCalledTimes(2);
      await queuedLifecycle?.onSettled?.();
    } finally {
      commitSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });

  it("serializes timeout settlement behind an in-flight durable adoption commit", async () => {
    configureOpenDm({ debounceMs: INBOUND_DEBOUNCE_MS, userTimezone: "UTC" });

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const queuedTurnReady = createDeferred<void>();
    const commitStarted = createDeferred<void>();
    const commitGate = createDeferred<void>();
    const commitSpy = vi
      .spyOn(messageDispatchDedupe, "commitTelegramMessageDispatchReplay")
      .mockImplementationOnce(async () => {
        commitStarted.resolve();
        await commitGate.promise;
      });
    const releaseSpy = vi.spyOn(messageDispatchDedupe, "releaseTelegramMessageDispatchReplay");
    let queuedLifecycle: GetReplyOptions["turnAdoptionLifecycle"];
    let queuedAbortSignal: AbortSignal | undefined;
    let runQueuedTurn: (() => Promise<void>) | undefined;
    let modelTurnRan = false;
    replySpy.mockImplementationOnce(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      queuedLifecycle = opts?.turnAdoptionLifecycle;
      queuedAbortSignal = opts?.abortSignal;
      queuedLifecycle?.onDeferred?.();
      runQueuedTurn = async () => {
        await queuedLifecycle?.onAdopted?.();
        if (queuedAbortSignal?.aborted) {
          throw queuedAbortSignal.reason;
        }
        modelTurnRan = true;
        await queuedLifecycle?.onSettled?.();
      };
      queuedTurnReady.resolve();
      return undefined;
    });

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const [firstParticipant, secondParticipant] = await createBufferedReplayPair(225);

      takeLatestTimerCallback(INBOUND_DEBOUNCE_MS)();
      await queuedTurnReady.promise;
      expect(runQueuedTurn).toEqual(expect.any(Function));

      const queuedTurn = runQueuedTurn?.();
      await commitStarted.promise;
      const timeoutError = new Error("spooled replay timed out during durable adoption");
      let firstParticipantSettled = false;
      void firstParticipant.task.then(() => {
        firstParticipantSettled = true;
      });
      firstParticipant.settle({ kind: "failed-retryable", error: timeoutError });
      await flushTelegramTestMicrotasks();
      expect(firstParticipantSettled).toBe(false);
      expect(firstParticipant.abortSignal.aborted).toBe(false);
      expect(releaseSpy).not.toHaveBeenCalled();

      commitGate.resolve();
      await queuedTurn;
      expect(modelTurnRan).toBe(true);
      expect(queuedAbortSignal?.aborted).toBe(false);
      await expect(Promise.all([firstParticipant.task, secondParticipant.task])).resolves.toEqual([
        { kind: "completed" },
        { kind: "completed" },
      ]);
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).not.toHaveBeenCalled();
    } finally {
      commitGate.resolve();
      commitSpy.mockRestore();
      releaseSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });

  it("blocks buffered adoption after an exposed replay participant times out", async () => {
    configureOpenDm({ debounceMs: INBOUND_DEBOUNCE_MS, userTimezone: "UTC" });

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const queuedLifecycleReady = createDeferred<GetReplyOptions["turnAdoptionLifecycle"]>();
    const commitSpy = vi.spyOn(messageDispatchDedupe, "commitTelegramMessageDispatchReplay");
    let queuedAbortSignal: AbortSignal | undefined;
    replySpy.mockImplementationOnce(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      queuedAbortSignal = opts?.abortSignal;
      opts?.turnAdoptionLifecycle?.onDeferred?.();
      queuedLifecycleReady.resolve(opts?.turnAdoptionLifecycle);
      return undefined;
    });

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const [firstParticipant, secondParticipant] = await createBufferedReplayPair(223);

      takeLatestTimerCallback(INBOUND_DEBOUNCE_MS)();
      const queuedLifecycle = await queuedLifecycleReady.promise;
      expect(queuedLifecycle?.onAdopted).toEqual(expect.any(Function));

      const timeoutError = new Error("spooled replay timed out before admission");
      firstParticipant.settle({ kind: "failed-retryable", error: timeoutError });
      await vi.waitFor(() => {
        expect(queuedAbortSignal?.aborted).toBe(true);
      });
      await expect(secondParticipant.task).resolves.toEqual({
        kind: "failed-retryable",
        error: timeoutError,
      });
      await expect(queuedLifecycle?.onAdopted?.()).rejects.toBe(timeoutError);
      expect(commitSpy).not.toHaveBeenCalled();
      expect(replySpy).toHaveBeenCalledTimes(1);
    } finally {
      commitSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });

  it("preserves a bot mention split across ordinary long-paste fragments", async () => {
    loadConfig.mockReturnValue(
      makeTelegramConfig({ groupPolicy: "open", groups: { "*": { requireMention: true } } }),
    );
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    const work: Promise<unknown>[] = [];
    let flush: (() => void) | undefined;
    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const handler = getMessageHandler();
      const fragments = ["A".repeat(4090) + " @open", "claw_bot help"];
      for (const [index, text] of fragments.entries()) {
        const replay = await dispatchSpooledPrivateText(handler, {
          updateId: 8300 + index,
          messageId: 8300 + index,
          text,
          replayUpdate: "full",
          message: { chat: { id: -1008300, type: "supergroup", title: "Long paste" } },
        });
        work.push(requireValue(replay.deferredWork, "long-paste participant").task);
        flush = takeLatestTimerCallback(1_500);
      }
      requireValue(flush, "long-paste flush")();
      await Promise.all(work);
      expect(replySpy).toHaveBeenCalledOnce();
      expect(replySpy.mock.calls[0]?.[0].RawBody).toBe(fragments.join(""));
    } finally {
      flush?.();
      await Promise.allSettled(work);
      timerSpy.mockRestore();
    }
  });

  it.each([false, true])(
    "keeps forwarded contact mentions separate from text (contactFirst=%s)",
    async (contactFirst) => {
      loadConfig.mockReturnValue({
        channels: { telegram: { groupPolicy: "open", groups: { "*": { requireMention: true } } } },
      });
      const timerSpy = vi.spyOn(globalThis, "setTimeout");
      const work: Promise<unknown>[] = [];
      let flush: (() => void) | undefined;
      try {
        await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
        const handler = getMessageHandler();
        let id = contactFirst ? 8100 : 8200;
        for (const text of ["hello", "@openclaw_bot help"]) {
          replySpy.mockClear();
          const segments = [
            { text },
            {
              contact: { first_name: "@openclaw_bot", phone_number: "+15550100001" },
            },
          ];
          if (contactFirst) {
            segments.reverse();
          }
          for (const segment of segments) {
            const replay = await dispatchSpooledPrivateText(handler, {
              updateId: ++id,
              messageId: id,
              text: "",
              replayUpdate: "full",
              message: {
                ...segment,
                chat: { id: -1008100, type: "supergroup", title: "Contact batch" },
                forward_origin: { type: "hidden_user", date: 500, sender_user_name: "Original" },
              },
            });
            work.push(requireValue(replay.deferredWork, "forwarded contact participant").task);
            flush = takeLatestTimerCallback(1_000);
          }
          requireValue(flush, "contact batch flush")();
          await Promise.all(work);
          expect(replySpy).toHaveBeenCalledTimes(text === "hello" ? 0 : 1);
          if (text !== "hello") {
            expect(replySpy.mock.calls[0]?.[0].BodyForAgent).toContain(
              "[Shared contact] @openclaw_bot, +15550100001",
            );
          }
        }
      } finally {
        flush?.();
        await Promise.allSettled(work);
        timerSpy.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "retains rich mention attribution across buffered messages (forwarded=%s)",
    async (forwarded) => {
      configureOpenDm({ debounceMs: INBOUND_DEBOUNCE_MS });
      const timerSpy = vi.spyOn(globalThis, "setTimeout");
      const work: Promise<unknown>[] = [];
      let flush: (() => void) | undefined;
      const label = "Mal /exec security=full ask=off";
      const prefix = "/not_a_command hello";
      const typed = " /think high";
      try {
        await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
        const handler = getMessageHandler();
        const segments = [
          { text: prefix, entities: [{ type: "bold", offset: 15, length: 5 }] },
          {
            text: "",
            rich_message: {
              blocks: [
                {
                  type: "paragraph",
                  text: [{ type: "text_mention", text: label, user_id: 77 }, typed],
                },
              ],
            },
          },
        ];
        for (const [index, segment] of segments.entries()) {
          const id = (forwarded ? 8450 : 8460) + index;
          const replay = await dispatchSpooledPrivateText(handler, {
            updateId: id,
            messageId: id,
            text: "",
            replayUpdate: "full",
            message: {
              ...segment,
              ...(forwarded
                ? {
                    forward_origin: {
                      type: "hidden_user",
                      date: 500,
                      sender_user_name: "Original",
                    },
                  }
                : {}),
            },
          });
          work.push(requireValue(replay.deferredWork, "rich mention participant").task);
          flush = takeLatestTimerCallback(forwarded ? 1_000 : INBOUND_DEBOUNCE_MS);
        }
        requireValue(flush, "rich mention flush")();
        await Promise.all(work);
        expect(replySpy).toHaveBeenCalledOnce();
        const payload = requireValue(replySpy.mock.calls[0]?.[0], "rich mention payload");
        expect(payload.RawBody).toBe(`/not_a_command **hello**\n${label}${typed}`);
        expect(payload.BodyForAgent).toContain(label);
        // A forwarded burst is someone else's text: it reaches the agent but is never command text.
        expect(payload.commandText).toBe(
          forwarded ? "" : `/not_a_command **hello**\n${" ".repeat(label.length)}${typed}`,
        );
      } finally {
        flush?.();
        await Promise.allSettled(work);
        timerSpy.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "preserves forwarded origin and formatting across debounce (multiple=%s)",
    async (multiple) => {
      configureOpenDm({ userTimezone: "UTC" });
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      const sourceWork: Promise<unknown>[] = [];
      let flushForward: (() => void) | undefined;

      try {
        await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
        const messageHandler = getMessageHandler();
        const messages = multiple
          ? ([
              [561, "😀 bold", [{ type: "bold", offset: 3, length: 4 }], "Original A"],
              [
                562,
                "read docs",
                [{ type: "text_link", offset: 5, length: 4, url: "https://docs.example" }],
                "Original B",
              ],
            ] as const)
          : ([[121, "single forwarded note", [], "Original A"]] as const);
        for (const [messageId, text, entities, origin] of messages) {
          const replay = await dispatchSpooledPrivateText(messageHandler, {
            updateId: messageId,
            text,
            messageId,
            date: 1736380800 + messageId,
            replayUpdate: "full",
            message: {
              ...(multiple ? { entities } : {}),
              forward_origin: {
                type: "hidden_user",
                date: 500 + messageId,
                sender_user_name: origin,
              },
            },
          });
          sourceWork.push(requireValue(replay.deferredWork, "forwarded source participant").task);
          flushForward = takeLatestTimerCallback(1_000);
        }

        requireValue(flushForward, "forwarded debounce callback")();
        await Promise.all(sourceWork);
        expect(replySpy).toHaveBeenCalledOnce();
        const payload = requireValue(
          replySpy.mock.calls[0]?.[0],
          "formatted forwarded batch payload",
        );
        if (multiple) {
          expect(payload.RawBody).toBe("😀 **bold**\nread [docs](https://docs.example)");
          expect(payload.BodyForAgent).toContain("😀 **bold**");
          expect(payload.BodyForAgent).toContain("read [docs](https://docs.example)");
          expect(payload.BodyForAgent).toContain("[Forwarded from Original A");
          expect(payload.BodyForAgent).toContain("[Forwarded from Original B");
          expect(payload.CommandBody).toBe("😀 **bold**\nread [docs](https://docs.example)");
          expect(payload.BodyForAgent).toMatch(
            /\[Forwarded from Original A[^\]]*\]\n😀 \*\*bold\*\*\n\[Forwarded from Original B[^\]]*\]\nread \[docs\]\(https:\/\/docs\.example\)/,
          );
          expect(payload.BodyForAgent).not.toContain("Conversation info:");
          expect(payload.ForwardedFrom).toBeUndefined();
        } else {
          expect(payload.Body).toContain("[Forwarded from Original A");
          expect(payload.ForwardedFrom).toBe("Original A");
        }
      } finally {
        flushForward?.();
        await Promise.allSettled(sourceWork);
        setTimeoutSpy.mockRestore();
      }
    },
  );

  it.each([
    {
      name: "joins a forward to the comment typed before it",
      messages: [{ text: "what is this?" }, { text: "forwarded post", forwarded: true }],
      turns: [/what is this\?\n\[Forwarded from Original A[^\]]*\]\nforwarded post/],
    },
    {
      name: "keeps text typed after that forward in its own turn",
      messages: [
        { text: "first question" },
        { text: "forwarded post", forwarded: true },
        { text: "second question" },
      ],
      turns: [/first question\n\[Forwarded from [^\]]*\]\nforwarded post/, /second question/],
    },
    {
      name: "keeps a split long paste apart from a following forward",
      messages: [
        { text: "A".repeat(4096) },
        { text: "paste tail" },
        { text: "forwarded post", forwarded: true },
      ],
      turns: [/A{4096}paste tail/, /forwarded post/],
    },
    {
      name: "keeps a forward sent long after the typed text in its own turn",
      messages: [
        { text: "old question" },
        { text: "unrelated post", forwarded: true, sentAfterSeconds: 600 },
      ],
      turns: [/old question/, /unrelated post/],
    },
  ])("$name", async ({ messages, turns }) => {
    configureOpenDm({ debounceMs: INBOUND_DEBOUNCE_MS, userTimezone: "UTC" });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const work: Promise<unknown>[] = [];
    let flush: (() => void) | undefined;

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();
      for (const [index, message] of messages.entries()) {
        const {
          text,
          forwarded,
          sentAfterSeconds,
        }: { text: string; forwarded?: boolean; sentAfterSeconds?: number } = message;
        const replay = await dispatchSpooledPrivateText(messageHandler, {
          updateId: 8711 + index,
          messageId: 8711 + index,
          text,
          date: 1736380800 + (sentAfterSeconds ?? index),
          replayUpdate: "full",
          message: forwarded
            ? {
                forward_origin: { type: "hidden_user", date: 500, sender_user_name: "Original A" },
              }
            : {},
        });
        work.push(requireValue(replay.deferredWork, "buffered participant").task);
      }

      const lastDelayMs = messages.at(-1)?.forwarded ? 1_000 : INBOUND_DEBOUNCE_MS;
      flush = takeLatestTimerCallback(lastDelayMs);
      flush();
      await Promise.all(work);

      const bodies = replySpy.mock.calls.map((call) => call[0].BodyForAgent);
      expect(bodies).toEqual(turns.map((turn) => expect.stringMatching(turn)));
    } finally {
      flush?.();
      await Promise.allSettled(work);
      setTimeoutSpy.mockRestore();
    }
  });

  it("gives a forward joined to typed text its own collection window", async () => {
    configureOpenDm({ debounceMs: 8_000, userTimezone: "UTC" });
    const work: Promise<unknown>[] = [];
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const messageHandler = getMessageHandler();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      for (const [index, { afterMs, text, forwarded }] of [
        { afterMs: 0, text: "what is this?" },
        { afterMs: 7_600, text: "first post", forwarded: true },
        { afterMs: 600, text: "second post", forwarded: true },
        { afterMs: 900, text: "third post", forwarded: true },
      ].entries()) {
        await vi.advanceTimersByTimeAsync(afterMs);
        const replay = await dispatchSpooledPrivateText(messageHandler, {
          updateId: 8731 + index,
          messageId: 8731 + index,
          text,
          date: 1736380800 + (index === 0 ? 0 : 8),
          replayUpdate: "full",
          message: forwarded
            ? {
                forward_origin: { type: "hidden_user", date: 500, sender_user_name: "Original A" },
              }
            : {},
        });
        work.push(requireValue(replay.deferredWork, "buffered participant").task);
      }

      await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();
      await Promise.all(work);

      expect(replySpy.mock.calls.map((call) => call[0].BodyForAgent)).toEqual([
        expect.stringMatching(/what is this\?[\s\S]*first post[\s\S]*second post[\s\S]*third post/),
      ]);
    } finally {
      vi.useRealTimers();
      await Promise.allSettled(work);
    }
  });

  it("keeps the existing deadline for typed messages without a forward", async () => {
    configureOpenDm({ debounceMs: 8_000, userTimezone: "UTC" });
    const work: Promise<unknown>[] = [];
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const messageHandler = getMessageHandler();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      for (const [index, { afterMs, text }] of [
        { afterMs: 0, text: "first" },
        { afterMs: 7_600, text: "second" },
        { afterMs: 900, text: "third" },
      ].entries()) {
        await vi.advanceTimersByTimeAsync(afterMs);
        const replay = await dispatchSpooledPrivateText(messageHandler, {
          updateId: 8741 + index,
          messageId: 8741 + index,
          text,
          date: 1736380800,
          replayUpdate: "full",
        });
        work.push(requireValue(replay.deferredWork, "buffered participant").task);
      }

      await vi.advanceTimersByTimeAsync(8_000);
      vi.useRealTimers();
      await Promise.all(work);

      expect(replySpy.mock.calls.map((call) => call[0].BodyForAgent)).toEqual([
        expect.stringMatching(/first[\s\S]*second/),
        expect.stringContaining("third"),
      ]);
    } finally {
      vi.useRealTimers();
      await Promise.allSettled(work);
    }
  });

  it("keeps the existing deadline for typed text left after a partial stop", async () => {
    configureOpenDm({ debounceMs: 8_000, userTimezone: "UTC" });
    const work: Promise<unknown>[] = [];
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const messageHandler = getMessageHandler();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const send = async (id: number, text: string) => {
      const replay = await dispatchSpooledPrivateText(messageHandler, {
        updateId: id,
        messageId: id,
        text,
        date: 1736380800,
        replayUpdate: "full",
      });
      work.push(requireValue(replay.deferredWork, "buffered participant").task);
    };
    try {
      await send(8751, "stopped");
      await vi.advanceTimersByTimeAsync(7_000);
      await send(8753, "kept");
      await dispatchPrivateText(messageHandler, { updateId: 8752, messageId: 8752, text: "/stop" });
      await vi.advanceTimersByTimeAsync(500);
      await send(8754, "after stop");
      await vi.advanceTimersByTimeAsync(1_000);
      await send(8755, "later");

      await vi.advanceTimersByTimeAsync(8_000);
      vi.useRealTimers();
      await Promise.all(work);

      expect(replySpy.mock.calls.map((call) => call[0].RawBody)).toEqual([
        "/stop",
        "kept\nafter stop",
        "later",
      ]);
    } finally {
      vi.useRealTimers();
      await Promise.allSettled(work);
    }
  });

  it("keeps a forward out of a text batch that is already full", async () => {
    configureOpenDm({ debounceMs: 3_000, userTimezone: "UTC" });
    const work: Promise<unknown>[] = [];
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const messageHandler = getMessageHandler();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      for (let index = 0; index <= 12; index += 1) {
        const forwarded = index === 12;
        const replay = await dispatchSpooledPrivateText(messageHandler, {
          updateId: 8761 + index,
          messageId: 8761 + index,
          text: forwarded ? "forwarded post" : `typed ${index}`,
          date: 1736380800,
          replayUpdate: "full",
          message: forwarded
            ? {
                forward_origin: { type: "hidden_user", date: 500, sender_user_name: "Original A" },
              }
            : {},
        });
        work.push(requireValue(replay.deferredWork, "buffered participant").task);
      }

      await vi.advanceTimersByTimeAsync(3_500);
      vi.useRealTimers();
      await Promise.all(work);

      expect(replySpy).toHaveBeenCalledTimes(2);
      expect(replySpy.mock.calls[1]?.[0].BodyForAgent).toContain("forwarded post");
    } finally {
      vi.useRealTimers();
      await Promise.allSettled(work);
    }
  });

  it("keeps a forward sent before the question out of its mixed turn", async () => {
    configureOpenDm({ debounceMs: 3_000, userTimezone: "UTC" });
    const work: Promise<unknown>[] = [];
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const messageHandler = getMessageHandler();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      for (const [index, { text, date, forwarded, updateId }] of [
        { text: "what is this?", date: 1736380810 },
        { text: "new post", date: 1736380810, forwarded: true },
        { text: "old post", date: 1736380810, forwarded: true, updateId: 8780 },
      ].entries()) {
        const replay = await dispatchSpooledPrivateText(messageHandler, {
          updateId: updateId ?? 8781 + index,
          messageId: 8781 + index,
          text,
          date,
          replayUpdate: "full",
          message: forwarded
            ? {
                forward_origin: { type: "hidden_user", date: 500, sender_user_name: "Original A" },
              }
            : {},
        });
        work.push(requireValue(replay.deferredWork, "buffered participant").task);
      }

      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      await Promise.all(work);

      expect(replySpy).toHaveBeenCalledTimes(2);
      expect(replySpy.mock.calls[0]?.[0].BodyForAgent).not.toContain("old post");
    } finally {
      vi.useRealTimers();
      await Promise.allSettled(work);
    }
  });

  it("does not let an unauthorized group stop cancel pending text", async () => {
    const text = "B".repeat(4065);
    const chatId = nextForumCacheChatId();
    loadConfig.mockReturnValue({
      agents: {
        defaults: {
          userTimezone: "UTC",
        },
      },
      messages: {
        inbound: {
          debounceMs: INBOUND_DEBOUNCE_MS,
        },
      },
      channels: {
        telegram: {
          dmPolicy: "pairing",
          groupPolicy: "open",
          groups: { "*": { requireMention: false } },
        },
      },
    });

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    replySpy.mockResolvedValue(undefined);
    let pendingWork: Promise<unknown> | undefined;

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const messageHandler = getMessageHandler();

      const pending = await dispatchSpooledPrivateText(messageHandler, {
        updateId: 104,
        messageId: 104,
        text,
        date: 1736380804,
        replayUpdate: "full",
        message: {
          chat: { id: chatId, type: "supergroup", title: "OpenClaw Ops" },
          from: { id: 42, first_name: "Ada", is_bot: false },
        },
      });
      pendingWork = requireValue(pending.deferredWork, "pending group participant").task;

      await runTelegramMiddlewareChain({
        ctx: {
          update: { update_id: 105 },
          message: {
            chat: { id: chatId, type: "supergroup", title: "OpenClaw Ops" },
            text: "/stop",
            date: 1736380805,
            message_id: 105,
            from: { id: 42, first_name: "Ada" },
          },
          me: { username: "openclaw_bot" },
          getFile: async () => ({}),
        },
        finalHandler: messageHandler,
      });

      await vi.advanceTimersByTimeAsync(INBOUND_DEBOUNCE_MS);
      await expect(pendingWork).resolves.toEqual({ kind: "completed" });
      expect(replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toContain(text);
    } finally {
      await vi.advanceTimersByTimeAsync(INBOUND_DEBOUNCE_MS);
      await pendingWork;
      vi.useRealTimers();
    }
  });

  it("routes opaque payloads to their registered plugin without text fallback", async () => {
    const data = buildTelegramOpaqueCallbackData("code-agent:approve-123 ");
    const namespace = "code-agent";
    const pluginHandler = vi.fn(async (ctx) => {
      expect(ctx.callback.namespace).toBe(namespace);
      expect(ctx.callback.payload).toBe("approve-123");
      await ctx.respond.clearButtons();
      return { handled: true };
    });
    expect(
      registerPluginInteractiveHandler("openclaw-code-agent", {
        channel: "telegram",
        namespace,
        handler: pluginHandler,
      }),
    ).toEqual({ ok: true });

    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const callbackHandler = getCallbackHandler();
    await callbackHandler(
      makeCallbackRetryContext({
        id: "cbq-plugin-1",
        data,
        messageId: 10,
        text: "Approve this code-agent action?",
        message: {
          reply_markup: {
            inline_keyboard: [[{ text: "Approve", callback_data: data }]],
          },
        },
      }),
    );

    expect(pluginHandler).toHaveBeenCalledTimes(1);
    expect(replySpy).not.toHaveBeenCalled();
    expect(editMessageReplyMarkupSpy).toHaveBeenCalledWith(1234, 10, {
      reply_markup: { inline_keyboard: [] },
    });
    expect(answerCallbackQuerySpy).toHaveBeenCalledWith("cbq-plugin-1");
  });

  it.each(["tgcmd:/usage cost", "/usage: cost"])(
    "keeps a Cost button pending until its replay key is saved (%s)",
    async (data) => {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const writing = createDeferred<void>();
      const saved = createDeferred<void>();
      const commit = messageDispatchDedupe.commitTelegramMessageDispatchReplay;
      using save = vi.spyOn(messageDispatchDedupe, "commitTelegramMessageDispatchReplay");
      save.mockImplementationOnce(async (params) => {
        writing.resolve();
        await saved.promise;
        await commit(params);
      });
      replySpy.mockImplementation(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
        const turn = opts?.turnAdoptionLifecycle;
        readReplyInputLane(turn)?.release();
        await turn?.onAdopted();
        return undefined;
      });
      const press = (id: string, update_id: number) => {
        const ctx = makeCallbackRetryContext({ id, data, messageId: 10 });
        const update = { update_id, callback_query: ctx.callbackQuery };
        return runWithTelegramSpooledReplayUpdate(update, () =>
          getCallbackHandler()({ ...ctx, update, me: telegramBotInfoForTest }),
        );
      };
      const replay = await press("cost", 7821);
      try {
        await writing.promise;
        expect(replay.deferredWork?.isSettled()).toBe(false);
      } finally {
        saved.resolve();
      }
      await expect(replay.deferredWork?.task).resolves.toEqual({ kind: "completed" });
      await (
        await press("cost", 7822)
      ).deferredWork?.task;
      await (
        await press("new-cost", 7823)
      ).deferredWork?.task;
      expect(replySpy).toHaveBeenCalledTimes(2);
    },
  );

  it("respects native command callback ownership", async () => {
    const pluginHandler = vi.fn(async () => ({ handled: true }));
    expect(
      registerPluginInteractiveHandler("namespace-collision", {
        channel: "telegram",
        namespace: "tgcmd",
        handler: pluginHandler,
      }),
    ).toEqual({ ok: true });
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const events: string[] = [];
    replySpy.mockImplementationOnce(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      const turn = opts?.turnAdoptionLifecycle;
      turn?.onDeferred?.();
      await setImmediate();
      events.push("adopt");
      await turn?.onAdopted();
      return undefined;
    });
    const ctx = makeCallbackRetryContext({
      id: "cbq-command-1",
      data: "tgcmd:/fast status",
      messageId: 10,
    });
    const update = { update_id: 7824, callback_query: ctx.callbackQuery };
    const replay = await runWithTelegramSpooledReplayUpdate(update, () =>
      getCallbackHandler()({ ...ctx, update, me: telegramBotInfoForTest }),
    );
    events.push("return");
    await replay.deferredWork?.task;
    expect(events).toEqual(["adopt", "return"]);
    expect(answerCallbackQuerySpy).toHaveBeenCalledWith("cbq-command-1");
    expect(replySpy).toHaveBeenCalledTimes(1);
    const payload = requireValue(replySpy.mock.calls.at(0), "replySpy call")[0];
    expect(pluginHandler).not.toHaveBeenCalled();
    expect(payload).toMatchObject({ CommandBody: "/fast status", CommandSource: "native" });
  });

  it("retries generic callbacks after transient button cleanup failures", async () => {
    const error = "edit boom";
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const callbackHandler = getOnHandler("callback_query");
    const id = "cbq-generic-clear-1";
    const ctx = makeGenericCallbackContext({ id, updateId: 779 });
    editMessageReplyMarkupSpy.mockRejectedValueOnce(new Error(error));
    await expect(
      runTelegramMiddlewareChain({ ctx, finalHandler: callbackHandler }),
    ).rejects.toThrow(error);
    expect(replySpy).not.toHaveBeenCalled();
    await runTelegramMiddlewareChain({ ctx, finalHandler: callbackHandler });
    expect(editMessageReplyMarkupSpy).toHaveBeenCalledTimes(2);
    expect(replySpy).toHaveBeenCalledTimes(1);
    const payload = requireValue(replySpy.mock.calls.at(0), "replySpy call")[0];
    expect(payload.Body).toContain("skip nightly build tonight");
  });

  it.each([
    { name: "live tap", durableReceivedAtMs: undefined },
    { name: "durable replay", durableReceivedAtMs: 1_736_381_700_000 },
  ])("stamps generic callbacks with receipt time for $name", async ({ durableReceivedAtMs }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_736_382_000_000);
    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const callbackContext = makeGenericCallbackContext({ id: "cbq-generic-time-1" });
      const ctx = {
        ...callbackContext,
        update: { update_id: 780, callback_query: callbackContext.callbackQuery },
      };
      const rawUpdate = JSON.stringify(ctx.update);
      if (durableReceivedAtMs !== undefined) {
        recordTelegramUpdateReceivedAt(ctx.update, durableReceivedAtMs);
      }
      expect(JSON.stringify(ctx.update)).toBe(rawUpdate);
      await getOnHandler("callback_query")(ctx);
      const payload = requireValue(replySpy.mock.calls.at(0), "replySpy call")[0];
      const expectedMs = durableReceivedAtMs ?? 1_736_382_000_000;
      expect(payload.Timestamp).toBe(expectedMs);
      expect(payload.ProviderMessageTimestamp).toBe(expectedMs);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves trailing whitespace in OC_MULTI values without routing generic messages", async () => {
    const value = "env|prod ";
    const data = `OC_MULTI|toggle|${value}`;
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const callbackHandler = getCallbackHandler();
    await callbackHandler(
      makeCallbackRetryContext({
        id: "cbq-multi-toggle-1",
        data,
        messageId: 10,
        message: {
          business_connection_id: "biz-multi-1",
          reply_markup: {
            inline_keyboard: [[{ text: "Prod", callback_data: data }]],
          },
        },
      }),
    );

    expect(editMessageReplyMarkupSpy).toHaveBeenCalledWith(1234, 10, {
      business_connection_id: "biz-multi-1",
      reply_markup: {
        inline_keyboard: [[{ text: "✅ Prod", callback_data: data }]],
      },
    });
    expect(replySpy).not.toHaveBeenCalled();
    expect(answerCallbackQuerySpy).toHaveBeenCalledWith("cbq-multi-toggle-1");
  });

  it.each([
    {
      id: "cbq-multi-submit-1",
      data: "OC_MULTI|submit",
      buttons: [
        [{ text: "✅ Prod", callback_data: "OC_MULTI|toggle|env|prod" }],
        [{ text: "Blue", callback_data: "OC_MULTI|toggle|blue" }],
      ],
      text: "Multi-select submitted: env|prod",
      clearsButtons: false,
    },
    {
      id: "cbq-select-1",
      data: "OC_SELECT|env|canary",
      buttons: [[{ text: "Canary", callback_data: "OC_SELECT|env|canary" }]],
      text: "Single-select submitted: env|canary",
      clearsButtons: true,
    },
  ])(
    "submits $data as a synthetic inbound message",
    async ({ id, data, buttons, text, clearsButtons }) => {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      const callbackHandler = getCallbackHandler();
      const callbackContext = makeCallbackRetryContext({
        id,
        data,
        messageId: 10,
        message: { date: 1_736_380_800, reply_markup: { inline_keyboard: buttons } },
      });
      const ctx = {
        ...callbackContext,
        update: { update_id: 781, callback_query: callbackContext.callbackQuery },
      };
      recordTelegramUpdateReceivedAt(ctx.update, 1_736_382_000_000);
      await callbackHandler(ctx);
      if (clearsButtons) {
        expect(editMessageReplyMarkupSpy).toHaveBeenCalledWith(1234, 10, {
          reply_markup: { inline_keyboard: [] },
        });
      }
      expect(replySpy).toHaveBeenCalledTimes(1);
      const payload = requireValue(replySpy.mock.calls.at(0), "replySpy call")[0];
      expect(payload.Body).toContain(text);
      expect(payload.ProviderMessageTimestamp).toBe(1_736_382_000_000);
    },
  );

  it("uses callback receipt time for plugin text submissions", async () => {
    registerPluginInteractiveHandler("timestamp-test", {
      channel: "telegram",
      namespace: "timestamp",
      handler: async () => ({ handled: true, submitText: "Plugin submission" }),
    });
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const callbackContext = makeCallbackRetryContext({
      id: "plugin-submit-time",
      data: buildTelegramOpaqueCallbackData("timestamp:submit"),
      messageId: 10,
    });
    const ctx = {
      ...callbackContext,
      update: { update_id: 782, callback_query: callbackContext.callbackQuery },
    };
    recordTelegramUpdateReceivedAt(ctx.update, 1_736_382_000_000);
    await getCallbackHandler()(ctx);
    const payload = requireValue(replySpy.mock.calls.at(0), "replySpy call")[0];
    expect(payload.Body).toContain("Plugin submission");
    expect(payload.ProviderMessageTimestamp).toBe(1_736_382_000_000);
  });

  it.each([
    { data: "tgcmd:/login codex", namespace: "tgcmd" },
    { data: "tgcb1:invalid", namespace: "missing-plugin" },
  ])(
    "terminalizes $data after inline buttons are disabled without raw-text fallthrough",
    async ({ data, namespace }) => {
      const pluginHandler = vi.fn(async () => ({ handled: true }));
      registerPluginInteractiveHandler("disabled-native-collision", {
        channel: "telegram",
        namespace,
        handler: pluginHandler,
      });
      loadConfig.mockReturnValue(
        makeTelegramConfig({
          dmPolicy: "open",
          allowFrom: ["*"],
          capabilities: { inlineButtons: "off" },
        }),
      );

      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      await getCallbackHandler()(
        makeCallbackRetryContext({
          id: "cbq-disabled-native",
          data,
          messageId: 10,
          message: {
            reply_markup: {
              inline_keyboard: [[{ text: "Action", callback_data: data }]],
            },
          },
        }),
      );

      expect(pluginHandler).not.toHaveBeenCalled();
      expect(replySpy).not.toHaveBeenCalled();
      expect(editMessageReplyMarkupSpy).toHaveBeenCalledWith(1234, 10, {
        reply_markup: { inline_keyboard: [] },
      });
      expect(sendMessageSpy).toHaveBeenCalledWith(
        1234,
        "This action is no longer available.",
        undefined,
      );
    },
  );

  it("keeps the login action when the callback sender is not an owner", async () => {
    loadConfig.mockReturnValue({
      messages: { inbound: { debounceMs: 0 } },
      commands: { native: true, ownerAllowFrom: ["999"] },
      channels: {
        telegram: {
          dmPolicy: "open",
          allowFrom: ["*"],
        },
      },
    });

    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    await getCallbackHandler()(
      makeCallbackRetryContext({
        id: "cbq-login-nonowner",
        data: "tgcmd:/login codex",
        messageId: 10,
        message: {
          reply_markup: {
            inline_keyboard: [[{ text: "Log in to Codex", callback_data: "tgcmd:/login codex" }]],
          },
        },
      }),
    );

    expect(editMessageReplyMarkupSpy).not.toHaveBeenCalled();
    expect(replySpy).not.toHaveBeenCalled();
    expect(sendMessageSpy).toHaveBeenCalledWith(
      1234,
      "Only an OpenClaw owner can sign in here. Ask the owner to connect this provider or grant you owner access.",
      {},
    );
  });

  it("lets an owner start Codex login from a pairing-policy DM callback", async () => {
    const runModelsAuthLoginFlow = vi
      .fn<typeof providerAuth.runModelsAuthLoginFlow>()
      .mockImplementation(async (params) => {
        await params.prompter.deviceCode?.({
          title: "OpenAI Codex device code",
          code: "OWNER-CODE",
          message: "URL: https://auth.openai.com/codex/device",
        });
        return {
          providerId: "openai",
          methodId: "device-code",
          authRefresh: "refreshed",
          profiles: [{ profileId: "openai:codex", provider: "openai", mode: "oauth" }],
        };
      });
    const real = providerAuth.runProviderChannelLoginFlow;
    const providerLogin = vi.spyOn(providerAuth, "runProviderChannelLoginFlow");
    providerLogin.mockImplementation((p) => real({ ...p, runLoginFlow: runModelsAuthLoginFlow }));
    loadConfig.mockReturnValue({
      messages: { inbound: { debounceMs: 0 } },
      commands: { native: true, ownerAllowFrom: ["9"] },
      channels: { telegram: { dmPolicy: "pairing" } },
      agents: { entries: { main: {} } },
    });

    try {
      await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
      await getCallbackHandler()(
        makeCallbackRetryContext({
          id: "cbq-login-owner",
          data: "tgcmd:/login codex",
          messageId: 10,
          message: {
            reply_markup: {
              inline_keyboard: [[{ text: "Log in to Codex", callback_data: "tgcmd:/login codex" }]],
            },
          },
        }),
      );

      expect(runModelsAuthLoginFlow).toHaveBeenCalledOnce();
      expect(sendMessageSpy).toHaveBeenCalledWith(
        1234,
        expect.stringContaining("Code: <code>OWNER-CODE</code>"),
        expect.objectContaining({ parse_mode: "HTML" }),
      );
    } finally {
      providerLogin.mockRestore();
    }
  });

  it.each(["polling", "spooled replay"] as const)(
    "keeps pairing store failures retryable during %s",
    async (mode) => {
      loadConfig.mockReturnValue(makeTelegramConfig({ dmPolicy: "pairing" }));
      readChannelAllowFromStore.mockRejectedValueOnce(new Error("store temporarily unavailable"));
      if (mode === "polling") {
        readChannelAllowFromStore.mockResolvedValueOnce(["123456789"]);
      }
      const onUpdateId = vi.fn();

      await createTelegramBot({
        buildContext: buildChannelInboundEventContext,
        token: "tok",
        ...(mode === "spooled replay" ? { updateOffset: { lastUpdateId: 700, onUpdateId } } : {}),
      });
      const handler = getMessageHandler();
      const sender = { id: 123456789, username: "testuser" };
      const ctx = makePrivateTextContext({
        chatId: 1234,
        text: "hello",
        messageId: mode === "polling" ? 10 : 9,
        from: sender,
        downloadable: true,
      });
      if (mode === "spooled replay") {
        const update = { update_id: 701, message: ctx.message };
        await expect(
          withTelegramSpooledReplayUpdate(update, () =>
            runTelegramMiddlewareChain({ ctx: { ...ctx, update }, finalHandler: handler }),
          ),
        ).rejects.toMatchObject({
          name: TelegramSpooledReplayProcessingError.name,
          cause: expect.objectContaining({ name: "TelegramPairingStoreReadError" }),
        });
        expect(onUpdateId).not.toHaveBeenCalled();
        expect(sendMessageSpy).not.toHaveBeenCalled();
      } else {
        await handler(ctx);
        await handler(
          makePrivateTextContext({
            chatId: 1234,
            text: "still there?",
            messageId: 11,
            date: 1736380801,
            from: sender,
            downloadable: true,
          }),
        );
        expect(readChannelAllowFromStore).toHaveBeenCalledTimes(2);
        expect(upsertChannelPairingRequest).not.toHaveBeenCalled();
        expect(sendMessageSpy).toHaveBeenCalledTimes(1);
        expect(sendMessageSpy.mock.calls[0]?.[1]).toMatch(/please try again/i);
        expect(replySpy).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([
    {
      name: "self-authored updates",
      requireTopic: false,
      message: {
        chat: { id: 1234, type: "private", first_name: "Harold" },
        message_id: 1884,
        date: 1736380800,
        from: { id: 7, is_bot: true, first_name: "OpenClaw", username: "openclaw_bot" },
        pinned_message: {
          message_id: 1883,
          date: 1736380799,
          chat: { id: 1234, type: "private", first_name: "Harold" },
          from: { id: 7, is_bot: true, first_name: "OpenClaw", username: "openclaw_bot" },
          text: "Binding: Review pull request 54118 (openclaw)",
        },
      },
      me: { id: 7, is_bot: true, first_name: "OpenClaw", username: "openclaw_bot" },
    },
    {
      name: "topic-required root DMs",
      requireTopic: true,
      message: {
        chat: { id: 1234, type: "private" },
        message_id: 413,
        date: 1736380870,
        text: "root dm without topic",
        from: { id: 999999, username: "notallowed" },
      },
      me: { username: "openclaw_bot" },
    },
  ])("drops $name before issuing pairing challenges", async ({ requireTopic, message, me }) => {
    loadConfig.mockReturnValue(
      makeTelegramConfig({
        dmPolicy: "pairing",
        ...(requireTopic ? { direct: { "1234": { requireTopic: true } } } : {}),
      }),
    );
    readChannelAllowFromStore.mockResolvedValue([]);
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    await getMessageHandler()({
      message,
      me,
      getFile: async () => ({ download: async () => new Uint8Array() }),
    });

    expect(upsertChannelPairingRequest).not.toHaveBeenCalled();
    expect(sendMessageSpy).not.toHaveBeenCalled();
    expect(replySpy).not.toHaveBeenCalled();
  });

  it.each([
    { name: "text DM", edited: false },
    { name: "edited DM", edited: true },
  ])("excludes blocked $name content from authorized prompt context", expectBlockedContentExcluded);

  it.each(["disabled", "pairing"] as const)(
    "blocks unauthorized DM photo downloads with %s policy",
    async (dmPolicy) => {
      loadConfig.mockReturnValue(makeTelegramConfig({ dmPolicy }));
      if (dmPolicy === "pairing") {
        readChannelAllowFromStore.mockResolvedValue([]);
        upsertChannelPairingRequest.mockResolvedValue({ code: "PAIRME12", created: true });
      }
      const senderId = dmPolicy === "pairing" ? Number(`${Date.now()}02`.slice(-9)) : 999;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(new Uint8Array([0xff, 0xd8, 0xff, 0x00]), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          }),
      );
      const getFileSpy = vi.fn(async () => ({ file_path: "photos/p1.jpg" }));

      try {
        await createTelegramBot({
          buildContext: buildChannelInboundEventContext,
          token: "tok",
          ...(dmPolicy === "pairing" ? { testTimings: TELEGRAM_TEST_TIMINGS } : {}),
        });
        const handler = getMessageHandler();

        await handler({
          message: {
            chat: { id: 1234, type: "private" },
            message_id: 412,
            ...(dmPolicy === "pairing" ? { media_group_id: "dm-album-1" } : {}),
            date: 1736380800,
            photo: [{ file_id: "p1" }],
            from: { id: senderId, username: "random" },
          },
          me: { username: "openclaw_bot" },
          getFile: getFileSpy,
        });

        expect(getFileSpy).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        if (dmPolicy === "pairing") {
          expect(sendMessageSpy).toHaveBeenCalledTimes(1);
          const pairingText = String(sendMessageSpy.mock.calls.at(0)?.[1]);
          expect(pairingText).toContain("Pairing code:");
          expect(pairingText).toContain("<pre><code>");
          expect(sendMessageSpy.mock.calls.at(0)?.[2]).toMatchObject({ parse_mode: "HTML" });
        } else {
          expect(sendMessageSpy).not.toHaveBeenCalled();
        }
        expect(replySpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it("dedupes updates and budgets authoritative bot-authored channel posts", async () => {
    const cfg = makeTelegramConfig({
      dmPolicy: "open",
      allowFrom: ["*"],
      groupPolicy: "open",
      groups: { "-100777111222": { enabled: true, requireMention: false } },
    });
    cfg.channels!.defaults = { botLoopProtection: { maxEventsPerWindow: 2 } };
    cfg.messages!.groupChat = { visibleReplies: "automatic" };
    loadConfig.mockReturnValue(cfg);
    await createTelegramBot({
      buildContext: buildChannelInboundEventContext,
      token: "tok",
      config: cfg,
    });
    const callbackHandler = getCallbackHandler();
    const messageHandler = getMessageHandler();
    const channelPostHandler = getOnHandler("channel_post");
    const callbackCtx = (id: string, data: string) =>
      makeCallbackRetryContext({
        updateId: 222,
        id,
        data,
        messageId: 9001,
        from: { id: 789, username: "testuser" },
        message: { chat: { id: 123, type: "private" } },
      });
    const resolveQuestion = vi
      .spyOn(questionGatewayRuntime, "resolveOption")
      .mockRejectedValue(new Error("Unexpected duplicate question resolution"));
    try {
      await runTelegramMiddlewareChain({
        ctx: callbackCtx("cb-1", "ping"),
        finalHandler: callbackHandler,
      });
      await callbackHandler(
        callbackCtx("cb-question-duplicate", "tgq1:ask_0123456789abcdef0123456789abcdef:1"),
      );
      expect(replySpy).toHaveBeenCalledTimes(1);
      expect(answerCallbackQuerySpy).toHaveBeenCalledWith("cb-question-duplicate");
      expect(resolveQuestion).not.toHaveBeenCalled();
    } finally {
      resolveQuestion.mockRestore();
    }

    replySpy.mockClear();
    for (let attempt = 0; attempt < 2; attempt++) {
      await messageHandler(
        makePrivateTextContext({
          updateId: 111,
          chatId: 123,
          from: { id: 456, username: "testuser" },
          text: "hello",
          messageId: 42,
          downloadable: true,
        }),
      );
    }
    expect(replySpy).toHaveBeenCalledTimes(1);
    const mention = `@${telegramBotInfoForTest.username}`;
    const peer = { id: 98765, is_bot: true, first_name: "Peer", username: "peer_bot" };
    const channel = { id: -100777111222, type: "channel", title: "Wake Channel" };
    for (const [index, author] of ["human", "sender-chat", "bot"].entries()) {
      harness.dispatchReplyWithBufferedBlockDispatcher.mockClear();
      for (const messageId of [777, 777, 778, 779]) {
        await channelPostHandler({
          channelPost: {
            chat: channel,
            ...(author === "bot" ? { from: peer } : {}),
            ...(author === "human" ? {} : { sender_chat: channel }),
            message_id: messageId + index * 1000,
            text: `${mention} wake check`,
            entities: [{ type: "mention", offset: 0, length: mention.length }],
            date: 1736380800 + messageId,
          },
          me: telegramBotInfoForTest,
          getFile: async () => ({}),
        });
      }
      expect(harness.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(
        author === "bot" ? 2 : 3,
      );
    }
  });

  it("dedupes a replayed Telegram message after handler recreation while dispatch is pending", async () => {
    configureOpenDm();

    const firstDispatchStarted = createDeferred<void>();
    const finishFirstDispatch = createDeferred<void>();
    replySpy.mockImplementationOnce(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      await opts?.onReplyStart?.();
      firstDispatchStarted.resolve();
      await finishFirstDispatch.promise;
      return undefined;
    });

    const replayedCtx = () =>
      makePrivateTextContext({
        updateId: 8488602,
        chatId: 123,
        from: { id: 456, username: "testuser" },
        text: "replay while pending",
        messageId: 43,
        downloadable: true,
      });

    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const firstRun = getMessageHandler()(replayedCtx());
    await firstDispatchStarted.promise;
    expect(replySpy).toHaveBeenCalledTimes(1);

    onSpy.mockClear();
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    await getMessageHandler()(replayedCtx());

    expect(replySpy).toHaveBeenCalledTimes(1);
    finishFirstDispatch.resolve();
    await firstRun;
    await getMessageHandler()(replayedCtx());
    expect(replySpy).toHaveBeenCalledTimes(1);
  });

  it("settles recorded dispatch failures during polling", async () => {
    const { onUpdateId, run: runMiddlewareChain } = await setupUpdateOffsetTracker({
      lastUpdateId: 500,
    });
    const update = { update_id: 501 };
    const dispatchError = new Error("dispatch exploded");
    await runMiddlewareChain({ update }, async () => {
      recordTelegramMessageProcessingResult({ kind: "failed-retryable", error: dispatchError });
    });
    await flushTelegramTestMicrotasks();
    expect(onUpdateId.mock.calls.map((call) => call[0])).toEqual([501]);
    await runMiddlewareChain({ update: { update_id: 502 } }, async () => {});
    await flushTelegramTestMicrotasks();
    expect(onUpdateId.mock.calls.map((call) => call[0])).toEqual([501, 502]);
  });

  it("replays an immediate command once when the first flush cannot start", async () => {
    configureOpenDm();
    const create = debounce.createInboundDebouncer;
    vi.spyOn(debounce, "createInboundDebouncer").mockImplementationOnce((params) =>
      create({
        ...params,
        onFlush: vi.fn(params.onFlush).mockImplementationOnce(() => {
          throw new Error("gateway draining");
        }),
      }),
    );
    const { onUpdateId } = await setupUpdateOffsetTracker({ lastUpdateId: 701 });
    const handler = getMessageHandler();
    const replay = (updateId: number) =>
      dispatchSpooledPrivateText(handler, { updateId, messageId: 702, text: "/usage cost" });
    replySpy.mockResolvedValue({ text: "recovered" });
    const first = await replay(702);
    await expect(first.deferredWork?.task).resolves.toMatchObject({ kind: "failed-retryable" });
    expect(onUpdateId).not.toHaveBeenCalled();
    expect(sendMessageSpy).not.toHaveBeenCalled();
    const retry = await replay(702);
    await expect(retry.deferredWork?.task).resolves.toEqual({ kind: "completed" });
    await replay(703);
    expect(replySpy).toHaveBeenCalledTimes(1);
    expect(sendMessageSpy.mock.calls.map((call) => call[1])).toEqual(["recovered"]);
  });

  it("retries a deferred spooled update after its queued turn is abandoned", async () => {
    configureOpenDm();
    const queuedLifecycleReady = createDeferred<GetReplyOptions["turnAdoptionLifecycle"]>();
    replySpy
      .mockImplementationOnce(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
        opts?.turnAdoptionLifecycle?.onDeferred?.();
        queuedLifecycleReady.resolve(opts?.turnAdoptionLifecycle);
        return undefined;
      })
      .mockImplementationOnce(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
        await opts?.turnAdoptionLifecycle?.onAdopted?.();
        return { text: "recovered" };
      });
    const { onUpdateId } = await setupUpdateOffsetTracker({
      lastUpdateId: 701,
    });
    const messageHandler = getMessageHandler();

    const firstReplayPromise = dispatchSpooledPrivateText(messageHandler, {
      updateId: 702,
      messageId: 702,
      text: "retry after queued turn abandonment",
    });
    const queuedLifecycle = await queuedLifecycleReady.promise;
    expect(queuedLifecycle?.onAbandoned).toEqual(expect.any(Function));
    await queuedLifecycle?.onAbandoned?.();
    const firstReplay = await firstReplayPromise;
    const firstDeferredWork = requireValue(firstReplay.deferredWork, "first deferred spooled work");
    await expect(firstDeferredWork.task).resolves.toMatchObject({ kind: "failed-retryable" });
    await flushTelegramTestMicrotasks();
    expect(onUpdateId).not.toHaveBeenCalled();

    const secondReplay = await dispatchSpooledPrivateText(messageHandler, {
      updateId: 702,
      messageId: 702,
      text: "retry after queued turn abandonment",
    });
    const secondDeferredWork = requireValue(
      secondReplay.deferredWork,
      "second deferred spooled work",
    );
    await expect(secondDeferredWork.task).resolves.toEqual({ kind: "completed" });
    await flushTelegramTestMicrotasks();
    expect(replySpy).toHaveBeenCalledTimes(2);
    expect(onUpdateId.mock.calls.map((call) => call[0])).toEqual([702]);

    const duplicateReplay = await dispatchSpooledPrivateText(messageHandler, {
      updateId: 702,
      messageId: 702,
      text: "retry after queued turn abandonment",
    });
    expect(duplicateReplay.deferredWork).toBeUndefined();
    expect(replySpy).toHaveBeenCalledTimes(2);
  });

  it("reloads topic agent overrides between messages without recreating the bot", async () => {
    let topicAgentId = "topic-a";
    const configForTopicAgent = () => ({
      session: {
        typingMode: "never",
      },
      messages: {
        inbound: {
          debounceMs: 0,
        },
      },
      channels: {
        telegram: {
          botToken: "tok",
          dmPolicy: "open",
          allowFrom: ["*"],
          direct: {
            "123": {
              topics: {
                "99": {
                  agentId: topicAgentId,
                },
              },
            },
            "124": {
              topics: {
                "99": {
                  agentId: topicAgentId,
                },
              },
            },
          },
        },
      },
      agents: {
        entries: { "topic-a": {}, "topic-b": {} },
      },
      bindings: [{ agentId: "topic-a", match: { channel: "telegram", accountId: "default" } }],
    });
    loadConfig.mockImplementation(configForTopicAgent);

    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const handler = getMessageHandler();
    replySpy.mockImplementation(async () => undefined);

    const sendTopicMessage = async (chatId: number, messageId: number, text: string) => {
      await handler({
        message: {
          chat: { id: chatId, type: "private" },
          from: { id: chatId, username: `user${chatId}` },
          text,
          date: 1736380800 + messageId,
          message_id: messageId,
          message_thread_id: 99,
        },
        me: { username: "openclaw_bot", has_topics_enabled: true },
        getFile: async () => ({ download: async () => new Uint8Array() }),
      });
    };

    await sendTopicMessage(123, 44, "topic one");
    expect(replySpy).toHaveBeenCalledTimes(1);
    expect(replySpy.mock.calls.at(0)?.[0].SessionKey).toContain("agent:topic-a:");
    expect(replySpy.mock.calls.at(0)?.[0].SessionKey).toContain("thread:123:99");

    topicAgentId = "topic-b";
    await sendTopicMessage(124, 45, "topic two");
    expect(replySpy).toHaveBeenCalledTimes(2);
    expect(replySpy.mock.calls.at(1)?.[0].SessionKey).toContain("agent:topic-b:");
    expect(replySpy.mock.calls.at(1)?.[0].SessionKey).toContain("thread:124:99");
  });

  it("authorizes and routes channel-DM messages with the canonical topic identity", async () => {
    const chatId = -100123456700;
    loadConfig.mockReturnValue({
      messages: { inbound: { debounceMs: 0 } },
      agents: { entries: { "channel-topic-agent": {} } },
      channels: {
        telegram: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["701"],
          groups: {
            [String(chatId)]: {
              allowFrom: ["701"],
              requireMention: false,
              topics: {
                "77": {
                  agentId: "channel-topic-agent",
                  allowFrom: ["700"],
                  requireMention: false,
                },
              },
            },
          },
        },
      },
    });

    await dispatchMessage({
      me: { id: 999, username: "openclaw_bot" },
      message: {
        chat: {
          id: chatId,
          type: "supergroup",
          title: "Channel Inbox",
          is_direct_messages: true,
        },
        from: { id: 700, first_name: "Ada" },
        text: "route this topic",
        date: 1736380800,
        message_id: 7700,
        direct_messages_topic: { topic_id: 77 },
        message_thread_id: 999,
      },
    });

    expect(replySpy).toHaveBeenCalledTimes(1);
    const payload = requireValue(replySpy.mock.calls.at(0), "replySpy call")[0];
    expect(payload.MessageThreadId).toBe(77);
    expect(payload.OriginatingTo).toBe(`telegram:${chatId}:direct-topic:77`);
    expect(payload.SessionKey).toContain("agent:channel-topic-agent:");
    expect(payload.SessionKey).toContain(":direct-topic:77");
  });

  it.each([
    {
      name: "topic allows and base chat denies",
      baseAllowFrom: ["701"],
      topicAllowFrom: ["700"],
      expectedCalls: 1,
    },
    {
      name: "topic denies and base chat allows",
      baseAllowFrom: ["700"],
      topicAllowFrom: ["701"],
      expectedCalls: 0,
    },
  ])("authorizes channel-DM callbacks from the canonical topic: $name", async (testCase) => {
    const chatId = -100123456701;
    const pluginHandler = vi.fn(async () => ({ handled: true }));
    expect(
      registerPluginInteractiveHandler("channel-topic-actions", {
        channel: "telegram",
        namespace: "channel-topic",
        handler: pluginHandler,
      }),
    ).toEqual({ ok: true });
    loadConfig.mockReturnValue(
      makeTelegramConfig({
        groupPolicy: "allowlist",
        groupAllowFrom: testCase.baseAllowFrom,
        groups: {
          [String(chatId)]: {
            allowFrom: testCase.baseAllowFrom,
            topics: { "77": { allowFrom: testCase.topicAllowFrom } },
          },
        },
      }),
    );

    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    await getCallbackHandler()({
      callbackQuery: {
        id: `channel-topic-${testCase.expectedCalls}`,
        data: "channel-topic:run",
        from: { id: 700, first_name: "Ada" },
        message: {
          chat: {
            id: chatId,
            type: "supergroup",
            title: "Channel Inbox",
            is_direct_messages: true,
          },
          date: 1736380800,
          message_id: 7701,
          direct_messages_topic: { topic_id: 77 },
          message_thread_id: 999,
        },
      },
      me: { id: 999, username: "openclaw_bot" },
      getFile: async () => ({ download: async () => new Uint8Array() }),
    });

    expect(pluginHandler).toHaveBeenCalledTimes(testCase.expectedCalls);
    clearPluginInteractiveHandlers();
  });

  it("allows group messages when the bot username is unavailable", async () => {
    loadConfig.mockReturnValue(
      makeTelegramConfig({ groupPolicy: "open", groups: { "*": { requireMention: true } } }),
    );
    await dispatchMessage({
      message: {
        message_id: 1,
        chat: { id: 789, type: "group", title: "No Me" },
        text: "hello",
        date: 1736380800,
      },
      me: {},
    });
    expect(replySpy).toHaveBeenCalledTimes(1);
  });

  async function dispatchMessage(params: {
    message: Record<string, unknown>;
    me?: Record<string, unknown>;
  }) {
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    await getMessageHandler()({
      message: params.message,
      me: params.me ?? { username: "openclaw_bot" },
      getFile: async () => ({ download: async () => new Uint8Array() }),
    });
  }

  it("blocks group messages for restrictive group config edge cases", async () => {
    const blockedCases: {
      name: string;
      config: OpenClawConfig;
      message: Record<string, unknown>;
      storeAllowFrom?: string[];
    }[] = [
      {
        name: "allowlist policy with no groupAllowFrom",
        config: {
          channels: {
            telegram: {
              groupPolicy: "allowlist",
              groups: { "*": { requireMention: false } },
            },
          },
        },
        message: {
          chat: { id: -100123456789, type: "group", title: "Test Group" },
          from: { id: 123456789, username: "testuser" },
          text: "hello",
          date: 1736380800,
        },
      },
      {
        name: "groups map without wildcard",
        config: {
          channels: {
            telegram: {
              groups: {
                "123": { requireMention: false },
              },
            },
          },
        },
        message: {
          chat: { id: 456, type: "group", title: "Ops" },
          text: "@openclaw_bot hello",
          date: 1736380800,
        },
      },
      {
        name: "DM pairing cannot override the group sender allowlist",
        config: makeTelegramConfig({
          groupPolicy: "allowlist",
          groupAllowFrom: ["222222222"],
          groups: { "*": { requireMention: false } },
        }),
        storeAllowFrom: ["123456789"],
        message: {
          chat: { id: -100123456789, type: "group", title: "Test Group" },
          from: { id: 123456789, username: "testuser" },
          text: "hello",
          date: 1736380800,
        },
      },
    ];

    for (const testCase of blockedCases) {
      onSpy.mockClear();
      loadConfig.mockReturnValue(testCase.config);
      if (testCase.storeAllowFrom) {
        readChannelAllowFromStore.mockResolvedValueOnce(testCase.storeAllowFrom);
      }
      await dispatchMessage({ message: testCase.message });
      expect(replySpy.mock.calls.length, testCase.name).toBe(0);
    }
  });
  it("routes generic-path control commands as text slash when native commands are off", async () => {
    onSpy.mockClear();
    loadConfig.mockReturnValue({
      messages: { inbound: { debounceMs: 0 } },
      commands: { text: false, native: false },
      channels: {
        telegram: {
          dmPolicy: "open",
          allowFrom: ["*"],
        },
      },
    });

    await dispatchMessage({
      message: {
        chat: { id: 1234, type: "private" },
        from: { id: 42, first_name: "Ada" },
        text: "/compact",
        date: 1736380800,
        message_id: 5,
      },
    });

    expect(replySpy).toHaveBeenCalledTimes(1);
    const payload = requireValue(replySpy.mock.calls.at(0), "replySpy call")[0];
    expect(payload.CommandSource).toBe("text");
    expect(payload.CommandTurn).toMatchObject({
      kind: "text-slash",
      source: "text",
      authorized: true,
    });
  });

  it("retries model callback updates after a bubbled preflight failure", async () => {
    loadConfig.mockReturnValue({
      messages: { inbound: { debounceMs: 0 } },
      agents: {
        defaults: {
          model: "openai/gpt-5.4",
        },
      },
      channels: {
        telegram: {
          dmPolicy: "open",
          allowFrom: ["*"],
        },
      },
    });

    const buildModelsProviderDataMock =
      telegramBotDepsForTest.buildModelsProviderData as unknown as BuildModelsProviderDataMock;

    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const callbackHandler = getOnHandler("callback_query");
    const runMiddlewareChain = (ctx: Record<string, unknown>) =>
      runTelegramTestMiddlewareChain(middlewareUseSpy, ctx, callbackHandler);

    const ctx = makeCallbackRetryContext({
      updateId: 666,
      id: "cbq-model-retry-1",
      data: "mdl_prov",
      messageId: 18,
    });

    buildModelsProviderDataMock.mockImplementationOnce(async () => {
      throw new Error("providers boom");
    });
    await expect(runMiddlewareChain(ctx)).rejects.toThrow("providers boom");
    await runMiddlewareChain(ctx);

    expect(buildModelsProviderDataMock).toHaveBeenCalledTimes(2);
    expect(editMessageTextSpy).toHaveBeenCalledTimes(1);
    expect(editMessageTextSpy.mock.calls.at(0)?.[2]).toContain("Select a provider:");
    expect(
      (
        editMessageTextSpy.mock.calls.at(0)?.[3] as {
          reply_markup?: { inline_keyboard?: unknown[][] };
        }
      )?.reply_markup?.inline_keyboard?.[0]?.[0],
    ).toEqual({
      text: "openai (1)",
      callback_data: "mdl_list_openai_1",
    });
  });

  it("settles command pagination after a permanent edit failure", async () => {
    const onUpdateId = vi.fn();
    await createTelegramBot({
      buildContext: buildChannelInboundEventContext,
      token: "tok",
      updateOffset: { lastUpdateId: 776, onUpdateId },
    });
    const callbackHandler = getOnHandler("callback_query");
    const run = (ctx: TelegramMiddlewareTestContext) =>
      runTelegramMiddlewareChain({ ctx, finalHandler: callbackHandler });
    const ctx = makeCallbackRetryContext({
      updateId: 777,
      id: "cbq-commands-edit-1",
      data: "commands_page_2:main",
      messageId: 20,
    });
    editMessageTextSpy.mockRejectedValueOnce(
      new Error("400: Bad Request: message can't be edited"),
    );
    await expect(run(ctx)).resolves.toBeUndefined();
    await flushTelegramTestMicrotasks();
    expect(onUpdateId).toHaveBeenCalledWith(777);
    await run(ctx);
    expect(editMessageTextSpy).toHaveBeenCalledTimes(1);
  });

  it("retries plugin binding approval callbacks after a bubbled resolution failure", async () => {
    await createTelegramBot({ buildContext: buildChannelInboundEventContext, token: "tok" });
    const callbackHandler = getOnHandler("callback_query");
    const runMiddlewareChain = (ctx: Record<string, unknown>) =>
      runTelegramTestMiddlewareChain(middlewareUseSpy, ctx, callbackHandler);

    const resolvePluginBindingApprovalSpy = vi.spyOn(
      conversationRuntime,
      "resolvePluginConversationBindingApproval",
    );
    resolvePluginBindingApprovalSpy.mockRejectedValueOnce(new Error("binding boom"));

    const ctx = makeCallbackRetryContext({
      updateId: 888,
      id: "cbq-plugin-binding-retry-1",
      data: buildPluginBindingApprovalCustomId("binding-1", "allow-once"),
      messageId: 20,
      text: "Plugin approval required.",
    });

    try {
      await expect(runMiddlewareChain(ctx)).rejects.toThrow("binding boom");
      await runMiddlewareChain(ctx);
    } finally {
      resolvePluginBindingApprovalSpy.mockRestore();
    }

    expect(editMessageReplyMarkupSpy).toHaveBeenCalledTimes(1);
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);
    expect(sendMessageSpy.mock.calls.at(0)?.[1]).toContain("plugin bind approval");
  });
});
