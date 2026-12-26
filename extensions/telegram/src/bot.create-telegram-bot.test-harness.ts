// Telegram plugin module implements bot.create telegram bot harness behavior.
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  useBundledProviderPolicyArtifactsForTest,
  type MockFn,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { GetReplyOptions, MsgContext, ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, vi } from "vitest";
import { telegramDirectDeliveryDepsForTest } from "./bot-delivery-deps.test-support.js";
import {
  readAmbientTranscriptWatermarkAsync,
  resolveAmbientTranscriptWatermarkKey,
} from "./bot-message-context.session.runtime.js";
import type { TelegramBotFixtureMocks } from "./bot-module-mocks.test-support.js";
import { runWithTelegramSpooledReplayUpdate } from "./bot-processing-outcome.js";
import { makePrivateTextContext } from "./bot.create-telegram-bot.test-support.js";
import {
  runTelegramChannelInboundEventWithHarness,
  runTelegramTestMiddlewareChain,
  type TelegramTestContext as TelegramMiddlewareTestContext,
  type TelegramTestMiddleware,
} from "./bot.test-helpers.js";
import {
  clearTelegramSessionStateFilesForTests,
  setTelegramPluginStateRuntimeForTests,
} from "./runtime-state.test-support.js";
import { resetTelegramMessageCacheForTest } from "./runtime.test-support.js";

useBundledProviderPolicyArtifactsForTest(["openai", "anthropic", "amazon-bedrock"]);

type AnyMock = ReturnType<typeof vi.fn>;
type AnyAsyncMock = ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
type TelegramBotRuntimeForTest = typeof import("./bot.runtime.js");
type GetRuntimeConfigFn =
  typeof import("openclaw/plugin-sdk/runtime-config-snapshot").getRuntimeConfig;
type GetSessionEntryFn = typeof import("openclaw/plugin-sdk/session-store-runtime").getSessionEntry;
type ResolveStorePathFn =
  typeof import("openclaw/plugin-sdk/session-store-runtime").resolveStorePath;
type ReadSessionUpdatedAtFn =
  typeof import("openclaw/plugin-sdk/session-store-runtime").readSessionUpdatedAtAsync;
type LoadWebMediaFn = typeof import("openclaw/plugin-sdk/web-media").loadWebMedia;
type ResolveTelegramApprovalForTest = NonNullable<TelegramBotFixtureMocks["resolveApproval"]>;
type DispatchReplyWithBufferedBlockDispatcherFn =
  typeof import("openclaw/plugin-sdk/reply-dispatch-runtime").dispatchReplyWithBufferedBlockDispatcher;
type DispatchReplyWithBufferedBlockDispatcherResult = Awaited<
  ReturnType<DispatchReplyWithBufferedBlockDispatcherFn>
>;
type DispatchReplyHarnessParams = Parameters<DispatchReplyWithBufferedBlockDispatcherFn>[0];
type ReplyPayloadLike = ReplyPayload;
type ReplySpyResult = ReplyPayloadLike | ReplyPayloadLike[] | undefined;
type ReplySpy = (ctx: MsgContext, opts?: GetReplyOptions) => Promise<ReplySpyResult>;

const { sessionStorePath } = vi.hoisted(() => {
  const tempRoot =
    process.platform === "win32"
      ? (process.env.TEMP ?? process.env.TMP ?? "C:\\Windows\\Temp")
      : (process.env.TMPDIR ?? "/tmp");
  const separator = process.platform === "win32" ? "\\" : "/";
  return {
    sessionStorePath: `${tempRoot.replace(/[\\/]+$/u, "")}${separator}openclaw-telegram-${
      process.pid
    }-${process.env.VITEST_POOL_ID ?? "0"}.json`,
  };
});

const { loadWebMedia } = vi.hoisted((): { loadWebMedia: MockFn<LoadWebMediaFn> } => ({
  loadWebMedia: vi.fn<LoadWebMediaFn>(),
}));

vi.mock("openclaw/plugin-sdk/web-media", () => ({
  loadWebMedia,
}));

const {
  getSessionEntryMock,
  getRuntimeConfig,
  readSessionUpdatedAtMock,
  recordInboundSessionMock,
  resolveStorePathMock,
} = vi.hoisted(
  (): {
    getSessionEntryMock: MockFn<GetSessionEntryFn>;
    getRuntimeConfig: MockFn<GetRuntimeConfigFn>;
    readSessionUpdatedAtMock: MockFn<ReadSessionUpdatedAtFn>;
    recordInboundSessionMock: MockFn<NonNullable<TelegramBotFixtureMocks["recordInboundSession"]>>;
    resolveStorePathMock: MockFn<ResolveStorePathFn>;
  } => ({
    getRuntimeConfig: vi.fn<GetRuntimeConfigFn>(() => ({})),
    resolveStorePathMock: vi.fn<ResolveStorePathFn>(
      (storePath?: string) => storePath ?? sessionStorePath,
    ),
    getSessionEntryMock: vi.fn<GetSessionEntryFn>(() => undefined),
    readSessionUpdatedAtMock: vi.fn<ReadSessionUpdatedAtFn>(async () => undefined),
    recordInboundSessionMock: vi.fn(async () => undefined),
  }),
);

export function getLoadConfigMock(): AnyMock {
  return getRuntimeConfig;
}

const { readChannelAllowFromStore, upsertChannelPairingRequest } = vi.hoisted(
  (): {
    readChannelAllowFromStore: MockFn<TelegramBotFixtureMocks["readChannelAllowFromStore"]>;
    upsertChannelPairingRequest: MockFn<TelegramBotFixtureMocks["upsertChannelPairingRequest"]>;
  } => ({
    readChannelAllowFromStore: vi.fn(async () => [] as string[]),
    upsertChannelPairingRequest: vi.fn(async () => ({
      code: "PAIRCODE",
      created: true,
    })),
  }),
);

export function getReadChannelAllowFromStoreMock(): MockFn<
  TelegramBotFixtureMocks["readChannelAllowFromStore"]
> {
  return readChannelAllowFromStore;
}

export function getUpsertChannelPairingRequestMock(): MockFn<
  TelegramBotFixtureMocks["upsertChannelPairingRequest"]
> {
  return upsertChannelPairingRequest;
}

const skillCommandListHoisted = vi.hoisted(() => ({
  prepareSkillCommandsForAgents: vi.fn<TelegramBotFixtureMocks["prepareSkillCommandsForAgents"]>(
    async () => [],
  ),
}));
const modelProviderDataHoisted = vi.hoisted(() => ({
  buildModelsProviderData: vi.fn() as MockFn<TelegramBotFixtureMocks["buildModelsProviderData"]>,
}));
const replySpyHoisted = vi.hoisted(() => ({
  replySpy: vi.fn<ReplySpy>(async (_ctx, opts) => {
    await opts?.onReplyStart?.();
    return undefined;
  }),
}));

async function dispatchHarnessReplies(
  params: DispatchReplyHarnessParams,
  runReply: (
    params: DispatchReplyHarnessParams,
  ) => Promise<ReplyPayloadLike | ReplyPayloadLike[] | undefined>,
): Promise<DispatchReplyWithBufferedBlockDispatcherResult> {
  await params.dispatcherOptions.typingCallbacks?.onReplyStart?.();
  const reply = await runReply(params);
  const payloads: ReplyPayloadLike[] =
    reply === undefined ? [] : Array.isArray(reply) ? reply : [reply];
  let finalCount = 0;
  for (const payload of payloads) {
    try {
      await params.dispatcherOptions.deliver?.(payload, { kind: "final" });
      finalCount += 1;
    } catch (err) {
      void params.dispatcherOptions.onError?.(err, { kind: "final" });
    }
  }
  return {
    queuedFinal: finalCount > 0,
    counts: {
      block: 0,
      final: finalCount,
      tool: 0,
    },
  };
}

const dispatchReplyHoisted = vi.hoisted(() => ({
  dispatchReplyWithBufferedBlockDispatcher: vi.fn<DispatchReplyWithBufferedBlockDispatcherFn>(
    async (params: DispatchReplyHarnessParams) =>
      await dispatchHarnessReplies(params, async (dispatchParams) => {
        return await replySpyHoisted.replySpy(dispatchParams.ctx, dispatchParams.replyOptions);
      }),
  ),
}));
export const dispatchReplyWithBufferedBlockDispatcher =
  dispatchReplyHoisted.dispatchReplyWithBufferedBlockDispatcher;
vi.mock("../../../src/auto-reply/reply/provider-dispatcher.js", () => ({
  dispatchReplyWithBufferedBlockDispatcherCore:
    dispatchReplyHoisted.dispatchReplyWithBufferedBlockDispatcher,
}));
vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  return {
    ...actual,
    runChannelInboundEvent: async (params: Parameters<typeof actual.runChannelInboundEvent>[0]) =>
      await runTelegramChannelInboundEventWithHarness(
        actual,
        params,
        dispatchReplyWithBufferedBlockDispatcher,
      ),
  };
});
export const prepareSkillCommandsForAgents = skillCommandListHoisted.prepareSkillCommandsForAgents;
const buildModelsProviderData = modelProviderDataHoisted.buildModelsProviderData;
export const replySpy = replySpyHoisted.replySpy;
const menuSyncHoisted = vi.hoisted(() => ({
  syncTelegramMenuCommands: vi.fn(async ({ bot, commandsToRegister }) => {
    await bot.api.setMyCommands(commandsToRegister);
  }),
}));
const syncTelegramMenuCommands = menuSyncHoisted.syncTelegramMenuCommands;

const systemEventsHoisted = vi.hoisted(() => ({
  enqueueSystemEventSpy: vi.fn<TelegramBotFixtureMocks["enqueueRoutedSystemEvent"]>(() => false),
}));
export const enqueueSystemEventSpy: MockFn<TelegramBotFixtureMocks["enqueueRoutedSystemEvent"]> =
  systemEventsHoisted.enqueueSystemEventSpy;
const execApprovalHoisted = vi.hoisted(
  (): { resolveExecApprovalSpy: MockFn<ResolveTelegramApprovalForTest> } => ({
    resolveExecApprovalSpy: vi.fn<ResolveTelegramApprovalForTest>(async () => ({
      applied: true,
      approval: {
        id: "test-approval",
        urlPath: "/approve/test-approval",
        createdAtMs: 1,
        expiresAtMs: 60_000,
        resolvedAtMs: 2,
        reason: "user",
        status: "allowed",
        decision: "allow-once",
        presentation: {
          kind: "exec",
          commandText: "echo test",
          allowedDecisions: ["allow-once", "deny"],
        },
      },
    })),
  }),
);
export const resolveExecApprovalSpy: MockFn<ResolveTelegramApprovalForTest> =
  execApprovalHoisted.resolveExecApprovalSpy;

const sentMessageCacheHoisted = vi.hoisted(() => ({
  wasSentByBot: vi.fn(() => false),
}));
const wasSentByBot = sentMessageCacheHoisted.wasSentByBot;

vi.doMock("./sent-message-cache.js", () => ({
  wasSentByBot: sentMessageCacheHoisted.wasSentByBot,
  recordSentMessage: vi.fn(),
}));

// All spy variables used inside vi.mock("grammy", ...) must be created via
// vi.hoisted() so they are available when the hoisted factory runs, regardless
// of module evaluation order across different test files.
const grammySpies = vi.hoisted(() => ({
  useSpy: vi.fn() as MockFn<(arg: unknown) => void>,
  middlewareUseSpy: vi.fn(),
  onSpy: vi.fn(),
  stopSpy: vi.fn(),
  commandSpy: vi.fn(),
  answerCallbackQuerySpy: vi.fn(async () => undefined) as AnyAsyncMock,
  sendChatActionSpy: vi.fn(),
  editMessageTextSpy: vi.fn(async () => ({ message_id: 88 })) as AnyAsyncMock,
  editMessageReplyMarkupSpy: vi.fn(async () => ({ message_id: 88 })) as AnyAsyncMock,
  deleteMessageSpy: vi.fn(async () => true) as AnyAsyncMock,
  deleteBusinessMessagesSpy: vi.fn(async () => true) as AnyAsyncMock,
  setMessageReactionSpy: vi.fn(async () => undefined) as AnyAsyncMock,
  setMyCommandsSpy: vi.fn(async () => undefined) as AnyAsyncMock,
  getMeSpy: vi.fn(async () => ({
    username: "openclaw_bot",
    has_topics_enabled: true,
  })) as AnyAsyncMock,
  getChatSpy: vi.fn(async () => undefined) as AnyAsyncMock,
  sendMessageSpy: vi.fn(async () => ({ message_id: 77 })) as AnyAsyncMock,
  sendAnimationSpy: vi.fn(async () => ({ message_id: 78 })) as AnyAsyncMock,
  sendPhotoSpy: vi.fn(async () => ({ message_id: 79 })) as AnyAsyncMock,
  getFileSpy: vi.fn(async () => ({ file_path: "media/file.jpg" })) as AnyAsyncMock,
}));

const useSpy: MockFn<(arg: unknown) => void> = grammySpies.useSpy;
export const middlewareUseSpy: AnyMock = grammySpies.middlewareUseSpy;
export const onSpy: AnyMock = grammySpies.onSpy;
const stopSpy: AnyMock = grammySpies.stopSpy;
export const commandSpy: AnyMock = grammySpies.commandSpy;
export const answerCallbackQuerySpy: AnyAsyncMock = grammySpies.answerCallbackQuerySpy;
const sendChatActionSpy: AnyMock = grammySpies.sendChatActionSpy;
export const editMessageTextSpy: AnyAsyncMock = grammySpies.editMessageTextSpy;
export const editMessageReplyMarkupSpy: AnyAsyncMock = grammySpies.editMessageReplyMarkupSpy;
export const deleteMessageSpy: AnyAsyncMock = grammySpies.deleteMessageSpy;
export const deleteBusinessMessagesSpy: AnyAsyncMock = grammySpies.deleteBusinessMessagesSpy;
const setMessageReactionSpy: AnyAsyncMock = grammySpies.setMessageReactionSpy;
const setMyCommandsSpy: AnyAsyncMock = grammySpies.setMyCommandsSpy;
export const getChatSpy: AnyAsyncMock = grammySpies.getChatSpy;
export const sendMessageSpy: AnyAsyncMock = grammySpies.sendMessageSpy;
const sendAnimationSpy: AnyAsyncMock = grammySpies.sendAnimationSpy;
const sendPhotoSpy: AnyAsyncMock = grammySpies.sendPhotoSpy;
export const getFileSpy: AnyAsyncMock = grammySpies.getFileSpy;

type RichMessageParams = {
  chat_id?: string | number;
  message_id?: number;
  rich_message?: {
    blocks?: Array<{ type?: string; text?: unknown }>;
    markdown?: string;
    html?: string;
  };
  [key: string]: unknown;
};

function getRichMessageText(params: RichMessageParams): string {
  const rich = params.rich_message;
  if (!rich) {
    return "";
  }
  if (rich.blocks) {
    // Test harness only needs a readable plain-ish projection for assertions.
    return rich.blocks
      .map((block) => {
        if (typeof block.text === "string") {
          return block.text;
        }
        return JSON.stringify(block.text ?? "");
      })
      .join("\n");
  }
  return rich.markdown ?? rich.html ?? "";
}

const throttlerHoisted = vi.hoisted(() => ({
  throttlerSpy: vi.fn(() => "throttler"),
}));
export const throttlerSpy: AnyMock = throttlerHoisted.throttlerSpy;
const telegramBotRuntimeForTest = {
  Bot: class {
    api = {
      config: { use: grammySpies.useSpy },
      answerCallbackQuery: grammySpies.answerCallbackQuerySpy,
      sendChatAction: grammySpies.sendChatActionSpy,
      editMessageText: grammySpies.editMessageTextSpy,
      editMessageReplyMarkup: grammySpies.editMessageReplyMarkupSpy,
      deleteMessage: grammySpies.deleteMessageSpy,
      deleteBusinessMessages: grammySpies.deleteBusinessMessagesSpy,
      setMessageReaction: grammySpies.setMessageReactionSpy,
      setMyCommands: grammySpies.setMyCommandsSpy,
      getMe: grammySpies.getMeSpy,
      getChat: grammySpies.getChatSpy,
      getChatMember: grammySpies.getChatSpy,
      sendMessage: grammySpies.sendMessageSpy,
      sendAnimation: grammySpies.sendAnimationSpy,
      sendPhoto: grammySpies.sendPhotoSpy,
      getFile: grammySpies.getFileSpy,
      raw: {
        sendRichMessage: async (params: RichMessageParams) => {
          const {
            chat_id,
            message_id: _messageId,
            rich_message: _richMessage,
            ...options
          } = params;
          return grammySpies.sendMessageSpy(chat_id, getRichMessageText(params), options);
        },
        editMessageText: async (params: RichMessageParams) => {
          const { chat_id, message_id, rich_message: _richMessage, ...options } = params;
          return grammySpies.editMessageTextSpy(
            chat_id,
            message_id,
            getRichMessageText(params),
            options,
          );
        },
      },
    };
    use = grammySpies.middlewareUseSpy;
    on = grammySpies.onSpy;
    stop = grammySpies.stopSpy;
    command = (name: string, handler: TelegramTestMiddleware) =>
      grammySpies.commandSpy(
        name,
        async (ctx: Record<string, unknown>, next?: () => Promise<void>) =>
          await handler(
            ctx,
            next ??
              (async () =>
                await getOnHandler("message")({
                  me: { id: 9876543210, username: "openclaw_bot" },
                  getFile: async () => ({}),
                  ...ctx,
                })),
          ),
      );
    catch = vi.fn();
    constructor(
      public token: string,
      public options?: { client?: { fetch?: typeof fetch }; botInfo?: unknown },
    ) {}
  } as unknown as TelegramBotRuntimeForTest["Bot"],
  apiThrottler: (() =>
    (
      throttlerHoisted.throttlerSpy as unknown as () => unknown
    )()) as unknown as TelegramBotRuntimeForTest["apiThrottler"],
};
export const telegramBotDepsForTest: TelegramBotFixtureMocks = {
  ...telegramDirectDeliveryDepsForTest,
  getRuntimeConfig: () => {
    const config = getRuntimeConfig();
    if (getRuntimeConfigSnapshot() !== config) {
      setRuntimeConfigSnapshot(config);
    }
    return config;
  },
  getSessionEntryAsync: async (params) => getSessionEntryMock(params),
  resolveStorePath: resolveStorePathMock,
  readSessionUpdatedAtAsync: readSessionUpdatedAtMock,
  readAmbientTranscriptWatermarkAsync,
  resolveAmbientTranscriptWatermarkKey,
  recordInboundSession: recordInboundSessionMock as TelegramBotFixtureMocks["recordInboundSession"],
  recordChannelActivity: vi.fn() as TelegramBotFixtureMocks["recordChannelActivity"],
  resolveInboundLastRouteSessionKey: ({ route, sessionKey }) =>
    route.lastRoutePolicy === "main" ? route.mainSessionKey : sessionKey,
  resolvePinnedMainDmOwnerFromAllowlist: () => null,
  buildChannelInboundEventContext,
  readChannelAllowFromStore:
    readChannelAllowFromStore as TelegramBotFixtureMocks["readChannelAllowFromStore"],
  upsertChannelPairingRequest:
    upsertChannelPairingRequest as TelegramBotFixtureMocks["upsertChannelPairingRequest"],
  enqueueRoutedSystemEvent:
    enqueueSystemEventSpy as TelegramBotFixtureMocks["enqueueRoutedSystemEvent"],
  dispatchReplyWithBufferedBlockDispatcher,
  loadWebMedia: loadWebMedia as TelegramBotFixtureMocks["loadWebMedia"],
  buildModelsProviderData:
    buildModelsProviderData as TelegramBotFixtureMocks["buildModelsProviderData"],
  prepareSkillCommandsForAgents:
    prepareSkillCommandsForAgents as TelegramBotFixtureMocks["prepareSkillCommandsForAgents"],
  syncTelegramMenuCommands:
    syncTelegramMenuCommands as TelegramBotFixtureMocks["syncTelegramMenuCommands"],
  wasSentByBot: wasSentByBot as TelegramBotFixtureMocks["wasSentByBot"],
  resolveApproval: resolveExecApprovalSpy,
};

const directDeliveryOverrides = vi.hoisted(
  (): {
    deliverReplies?: TelegramBotFixtureMocks["deliverReplies"];
  } => ({}),
);

export function mockTelegramDirectDelivery(
  deliver: TelegramBotFixtureMocks["deliverReplies"],
): void {
  directDeliveryOverrides.deliverReplies = deliver;
}

vi.mock("./bot/delivery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./bot/delivery.js")>();
  return {
    ...actual,
    deliverReplies: (...args: Parameters<typeof actual.deliverReplies>) =>
      (directDeliveryOverrides.deliverReplies ?? actual.deliverReplies)(...args),
    deliverStructuredReplies: (...args: Parameters<typeof actual.deliverStructuredReplies>) =>
      (directDeliveryOverrides.deliverReplies ?? actual.deliverStructuredReplies)(...args),
  };
});

vi.mock("openclaw/plugin-sdk/channel-outbound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-outbound")>()),
  // This harness proves the direct-delivery fallback, not durable owner admission.
  deliverStructuredInboundReplyWithMessageSendContext: async () => ({
    status: "unsupported",
    reason: "missing_outbound_handler",
  }),
}));

vi.mock("openclaw/plugin-sdk/runtime-config-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-config-snapshot")>()),
  readRuntimeConfig: (...args: Parameters<TelegramBotFixtureMocks["getRuntimeConfig"]>) =>
    telegramBotDepsForTest.getRuntimeConfig(...args),
}));

vi.mock("openclaw/plugin-sdk/session-store-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/session-store-runtime")>()),
  resolveStorePath: (...args: Parameters<TelegramBotFixtureMocks["resolveStorePath"]>) =>
    telegramBotDepsForTest.resolveStorePath(...args),
  getSessionEntryAsync: (...args: Parameters<TelegramBotFixtureMocks["getSessionEntryAsync"]>) =>
    telegramBotDepsForTest.getSessionEntryAsync(...args),
  readSessionUpdatedAtAsync: (
    ...args: Parameters<TelegramBotFixtureMocks["readSessionUpdatedAtAsync"]>
  ) => telegramBotDepsForTest.readSessionUpdatedAtAsync(...args),
}));

vi.mock("openclaw/plugin-sdk/conversation-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/conversation-runtime")>()),
  readChannelAllowFromStore: (
    ...args: Parameters<TelegramBotFixtureMocks["readChannelAllowFromStore"]>
  ) => telegramBotDepsForTest.readChannelAllowFromStore(...args),
  recordInboundSession: (...args: Parameters<TelegramBotFixtureMocks["recordInboundSession"]>) =>
    telegramBotDepsForTest.recordInboundSession(...args),
  upsertChannelPairingRequest: (
    ...args: Parameters<TelegramBotFixtureMocks["upsertChannelPairingRequest"]>
  ) => telegramBotDepsForTest.upsertChannelPairingRequest(...args),
}));

vi.mock("openclaw/plugin-sdk/channel-activity-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-activity-runtime")>()),
  recordChannelActivity: (...args: Parameters<TelegramBotFixtureMocks["recordChannelActivity"]>) =>
    telegramBotDepsForTest.recordChannelActivity(...args),
}));

vi.mock("openclaw/plugin-sdk/routing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/routing")>()),
  resolveInboundLastRouteSessionKey: (
    ...args: Parameters<TelegramBotFixtureMocks["resolveInboundLastRouteSessionKey"]>
  ) => telegramBotDepsForTest.resolveInboundLastRouteSessionKey(...args),
}));

vi.mock("openclaw/plugin-sdk/security-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/security-runtime")>()),
  resolvePinnedMainDmOwnerFromAllowlist: (
    ...args: Parameters<TelegramBotFixtureMocks["resolvePinnedMainDmOwnerFromAllowlist"]>
  ) => telegramBotDepsForTest.resolvePinnedMainDmOwnerFromAllowlist(...args),
}));

vi.mock("openclaw/plugin-sdk/system-event-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/system-event-runtime")>()),
  enqueueRoutedSystemEvent: (
    ...args: Parameters<TelegramBotFixtureMocks["enqueueRoutedSystemEvent"]>
  ) => telegramBotDepsForTest.enqueueRoutedSystemEvent(...args),
}));

vi.mock("openclaw/plugin-sdk/models-provider-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/models-provider-runtime")>()),
  buildPreparedModelsProviderData: (
    ...args: Parameters<TelegramBotFixtureMocks["buildModelsProviderData"]>
  ) => telegramBotDepsForTest.buildModelsProviderData(...args),
}));

vi.mock("openclaw/plugin-sdk/skill-commands-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/skill-commands-runtime")>()),
  prepareSkillCommandsForAgents: (
    ...args: Parameters<TelegramBotFixtureMocks["prepareSkillCommandsForAgents"]>
  ) => telegramBotDepsForTest.prepareSkillCommandsForAgents(...args),
}));

vi.mock("./bot-native-command-menu.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bot-native-command-menu.js")>()),
  syncTelegramMenuCommands: (
    ...args: Parameters<TelegramBotFixtureMocks["syncTelegramMenuCommands"]>
  ) => telegramBotDepsForTest.syncTelegramMenuCommands(...args),
}));

vi.mock("./sent-message-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sent-message-cache.js")>()),
  wasSentByBot: (...args: Parameters<TelegramBotFixtureMocks["wasSentByBot"]>) =>
    telegramBotDepsForTest.wasSentByBot(...args),
}));

vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/approval-gateway-runtime")>()),
  resolveApprovalOverGateway: (...args: Parameters<TelegramBotFixtureMocks["resolveApproval"]>) =>
    telegramBotDepsForTest.resolveApproval(...args),
}));

vi.doMock("./bot.runtime.js", () => telegramBotRuntimeForTest);

export const getOnHandler = (event: string) => {
  const handler = onSpy.mock.calls.find(([filter]) =>
    Array.isArray(filter) ? filter.includes(event) : filter === event,
  )?.[1];
  if (!handler) {
    throw new Error(`Missing handler for event: ${event}`);
  }
  return handler as (ctx: Record<string, unknown>) => Promise<void>;
};

const DEFAULT_TELEGRAM_TEST_CONFIG: OpenClawConfig = {
  messages: { inbound: { debounceMs: 0 } },
  agents: {
    defaults: {
      userTimezone: "UTC",
    },
  },
  channels: {
    telegram: { dmPolicy: "open", allowFrom: ["*"] },
  },
};

beforeEach(() => {
  directDeliveryOverrides.deliverReplies = undefined;
  clearRuntimeConfigSnapshot();
  resetTelegramMessageCacheForTest();
  setTelegramPluginStateRuntimeForTests();
  getRuntimeConfig.mockReset();
  getRuntimeConfig.mockReturnValue(DEFAULT_TELEGRAM_TEST_CONFIG);
  clearTelegramSessionStateFilesForTests(sessionStorePath);
  resolveStorePathMock.mockReset();
  resolveStorePathMock.mockImplementation((storePath?: string) => storePath ?? sessionStorePath);
  getSessionEntryMock.mockReset();
  getSessionEntryMock.mockReturnValue(undefined);
  readSessionUpdatedAtMock.mockReset();
  readSessionUpdatedAtMock.mockResolvedValue(undefined);
  recordInboundSessionMock.mockReset();
  recordInboundSessionMock.mockResolvedValue(undefined);
  loadWebMedia.mockReset();
  readChannelAllowFromStore.mockReset();
  readChannelAllowFromStore.mockResolvedValue([]);
  upsertChannelPairingRequest.mockReset();
  upsertChannelPairingRequest.mockResolvedValue({ code: "PAIRCODE", created: true } as const);
  onSpy.mockReset();
  commandSpy.mockReset();
  stopSpy.mockReset();
  useSpy.mockReset();
  replySpy.mockReset();
  replySpy.mockImplementation(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
    await opts?.onReplyStart?.();
    return undefined;
  });
  resolveExecApprovalSpy.mockReset();
  resolveExecApprovalSpy.mockResolvedValue({
    applied: true,
    approval: {
      id: "test-approval",
      urlPath: "/approve/test-approval",
      createdAtMs: 1,
      expiresAtMs: 60_000,
      resolvedAtMs: 2,
      reason: "user",
      status: "allowed",
      decision: "allow-once",
      presentation: {
        kind: "exec",
        commandText: "echo test",
        allowedDecisions: ["allow-once", "deny"],
      },
    },
  });
  dispatchReplyWithBufferedBlockDispatcher.mockReset();
  dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
    async (params: DispatchReplyHarnessParams) =>
      await dispatchHarnessReplies(params, async (dispatchParams) => {
        return await replySpy(dispatchParams.ctx, dispatchParams.replyOptions);
      }),
  );
  syncTelegramMenuCommands.mockReset();
  syncTelegramMenuCommands.mockImplementation(async ({ bot, commandsToRegister }) => {
    await bot.api.setMyCommands(commandsToRegister);
  });

  sendAnimationSpy.mockReset();
  sendAnimationSpy.mockResolvedValue({ message_id: 78 });
  sendPhotoSpy.mockReset();
  sendPhotoSpy.mockResolvedValue({ message_id: 79 });
  sendMessageSpy.mockReset();
  sendMessageSpy.mockResolvedValue({ message_id: 77 });
  getFileSpy.mockReset();
  getFileSpy.mockResolvedValue({ file_path: "media/file.jpg" });

  setMessageReactionSpy.mockReset();
  setMessageReactionSpy.mockResolvedValue(undefined);
  answerCallbackQuerySpy.mockReset();
  answerCallbackQuerySpy.mockResolvedValue(undefined);
  sendChatActionSpy.mockReset();
  sendChatActionSpy.mockResolvedValue(undefined);
  setMyCommandsSpy.mockReset();
  setMyCommandsSpy.mockResolvedValue(undefined);
  getChatSpy.mockReset();
  getChatSpy.mockResolvedValue(undefined);
  grammySpies.getMeSpy.mockReset();
  grammySpies.getMeSpy.mockResolvedValue({
    username: "openclaw_bot",
    has_topics_enabled: true,
  });
  editMessageTextSpy.mockReset();
  editMessageTextSpy.mockResolvedValue({ message_id: 88 });
  editMessageReplyMarkupSpy.mockReset();
  editMessageReplyMarkupSpy.mockResolvedValue({ message_id: 88 });
  deleteMessageSpy.mockReset();
  deleteMessageSpy.mockResolvedValue(true);
  deleteBusinessMessagesSpy.mockReset();
  deleteBusinessMessagesSpy.mockResolvedValue(true);
  enqueueSystemEventSpy.mockReset();
  wasSentByBot.mockReset();
  wasSentByBot.mockReturnValue(false);
  prepareSkillCommandsForAgents.mockReset();
  prepareSkillCommandsForAgents.mockResolvedValue([]);
  buildModelsProviderData.mockReset();
  buildModelsProviderData.mockResolvedValue({
    byProvider: new Map([["openai", new Set(["gpt-5.4"])]]),
    providers: ["openai"],
    resolvedDefault: { provider: "openai", model: "gpt-5.4" },
    modelNames: new Map(),
    modelCatalog: [{ provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: false }],
  });
  middlewareUseSpy.mockReset();
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
});

type TelegramMessageHandler = (ctx: TelegramMiddlewareTestContext) => Promise<void>;

export async function dispatchPrivateText(
  messageHandler: TelegramMessageHandler,
  params: Parameters<typeof makePrivateTextContext>[0],
): Promise<void> {
  await runTelegramMiddlewareChain({
    ctx: makePrivateTextContext(params),
    finalHandler: messageHandler,
  });
}

export async function dispatchSpooledPrivateText(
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

export async function runTelegramMiddlewareChain(params: {
  ctx: TelegramMiddlewareTestContext;
  finalHandler: (ctx: TelegramMiddlewareTestContext) => Promise<void>;
}): Promise<void> {
  await runTelegramTestMiddlewareChain(middlewareUseSpy, params.ctx, params.finalHandler);
}

export async function withTelegramSpooledReplayUpdate<T>(
  update: object,
  fn: () => Promise<T>,
): Promise<T> {
  return (await runWithTelegramSpooledReplayUpdate(update, fn)).value;
}
