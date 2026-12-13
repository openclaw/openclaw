// Telegram tests cover bot message dispatch plugin behavior.
import type { Bot } from "grammy";
import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { telegramDirectDeliveryDepsForTest } from "./bot-delivery-deps.test-support.js";
import { withTelegramTestSettledReceipt } from "./bot-message-dispatch-receipt.test-support.js";
import type { TelegramBotFixtureMocks } from "./bot-module-mocks.test-support.js";
import { createTestDraftStream } from "./draft-stream.test-helpers.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { clearTelegramRuntimeForTest as clearTelegramRuntime } from "./runtime.test-support.js";
import { resolveTelegramTopicNameCacheScope } from "./topic-name-cache.js";

export type DispatchReplyWithBufferedBlockDispatcherArgs = Parameters<
  TelegramBotFixtureMocks["dispatchReplyWithBufferedBlockDispatcher"]
>[0];

type ReplyOptions = DispatchReplyWithBufferedBlockDispatcherArgs["replyOptions"];
type ToolStart = Parameters<NonNullable<NonNullable<ReplyOptions>["onToolStart"]>>[0] & {
  name: string;
  toolCallId: string;
};

/** Emit the producer's prepared item before the independent raw tool callback. */
export async function emitToolStart(options: ReplyOptions, payload: ToolStart) {
  const item = projectAgentToolActivity({
    ...payload,
    phase: payload.phase === "update" ? "update" : "start",
  });
  await options?.onItemEvent?.(item);
  return await options?.onToolStart?.(payload);
}

const createTelegramDraftStreamHoisted = vi.hoisted(() => vi.fn());
const dispatchReplyWithBufferedBlockDispatcherHoisted = vi.hoisted(() =>
  vi.fn<(params: DispatchReplyWithBufferedBlockDispatcherArgs) => Promise<unknown>>(),
);
const deliverRepliesHoisted = vi.hoisted(() => vi.fn());
const deliverInboundReplyWithMessageSendContextHoisted = vi.hoisted(() => vi.fn());
const emitTelegramMessageSentHooksHoisted = vi.hoisted(() => vi.fn());
const recordOutboundMessageForPromptContextHoisted = vi.hoisted(() => vi.fn());
const editMessageTelegramHoisted = vi.hoisted(() => vi.fn());
const editMessageReplyMarkupTelegramHoisted = vi.hoisted(() => vi.fn());
const reactMessageTelegramHoisted = vi.hoisted(() => vi.fn());
const loadConfigHoisted = vi.hoisted(() => vi.fn(() => ({})));
const readChannelAllowFromStoreHoisted = vi.hoisted(() => vi.fn(async () => []));
const upsertChannelPairingRequestHoisted = vi.hoisted(() =>
  vi.fn(async () => ({
    code: "PAIRCODE",
    created: true,
  })),
);
const enqueueSystemEventHoisted = vi.hoisted(() => vi.fn());
const buildModelsProviderDataHoisted = vi.hoisted(() =>
  vi.fn(async () => ({
    byProvider: new Map<string, Set<string>>(),
    providers: [],
    resolvedDefault: { provider: "openai", model: "gpt-test" },
    modelNames: new Map<string, string>(),
    modelCatalog: [],
  })),
);
const prepareSkillCommandsForAgentsHoisted = vi.hoisted(() => vi.fn(async () => []));
const createChannelMessageReplyPipelineHoisted = vi.hoisted(() =>
  vi.fn(() => ({
    responsePrefix: undefined,
    responsePrefixContextProvider: () => ({ identityName: undefined }),
    resolveResponsePrefix: () => undefined,
    onModelSelected: () => undefined,
  })),
);
const wasSentByBotHoisted = vi.hoisted(() => vi.fn(() => false));
const appendAssistantMirrorMessageByIdentityHoisted = vi.hoisted(() =>
  vi.fn<
    (
      params?: unknown,
    ) => Promise<
      | { ok: true; messageId: string }
      | { ok: false; reason: string; code?: "blocked" | "session-rebound" }
    >
  >(async () => ({
    ok: true,
    messageId: "m1",
  })),
);
const getSessionEntryHoisted = vi.hoisted(() => vi.fn());
const loadSessionStoreHoisted = vi.hoisted(() => vi.fn());
const approveTopicInputHoisted = vi.hoisted(() => vi.fn<(raw: string) => string | undefined>());
const readLatestAssistantTextByIdentityHoisted = vi.hoisted(() =>
  vi.fn<
    typeof import("openclaw/plugin-sdk/session-transcript-runtime").readLatestAssistantTextByIdentity
  >(async () => undefined),
);
const resolveStorePathHoisted = vi.hoisted(() => vi.fn(() => "/tmp/sessions.json"));
const generateTopicLabelHoisted = vi.hoisted(() => vi.fn());
const describeStickerImageHoisted = vi.hoisted(() =>
  vi.fn(async (): Promise<string | null> => null),
);
const resolveAgentDirHoisted = vi.hoisted(() => vi.fn(() => "/tmp/agent"));
const resolveHumanDelayConfigHoisted = vi.hoisted(() => vi.fn());
const getAgentScopedMediaLocalRootsHoisted = vi.hoisted(() =>
  vi.fn((_cfg: unknown, agentId: string) => [`/tmp/.openclaw/workspace-${agentId}`]),
);
const resolveChunkModeHoisted = vi.hoisted(() => vi.fn(() => undefined));
const getGlobalHookRunnerHoisted = vi.hoisted(() => vi.fn());

export const createTelegramDraftStream = createTelegramDraftStreamHoisted;
export const dispatchReplyWithBufferedBlockDispatcher =
  dispatchReplyWithBufferedBlockDispatcherHoisted;
export const deliverReplies = deliverRepliesHoisted;
export const deliverInboundReplyWithMessageSendContext =
  deliverInboundReplyWithMessageSendContextHoisted;
export const emitTelegramMessageSentHooks = emitTelegramMessageSentHooksHoisted;
const recordOutboundMessageForPromptContext = recordOutboundMessageForPromptContextHoisted;
export const editMessageTelegram = editMessageTelegramHoisted;
export const editMessageReplyMarkupTelegram = editMessageReplyMarkupTelegramHoisted;
const reactMessageTelegram = reactMessageTelegramHoisted;
const loadConfig = loadConfigHoisted;
const readChannelAllowFromStore = readChannelAllowFromStoreHoisted;
const upsertChannelPairingRequest = upsertChannelPairingRequestHoisted;
const enqueueSystemEvent = enqueueSystemEventHoisted;
const buildModelsProviderData = buildModelsProviderDataHoisted;
const prepareSkillCommandsForAgents = prepareSkillCommandsForAgentsHoisted;
const createChannelMessageReplyPipeline = createChannelMessageReplyPipelineHoisted;
const wasSentByBot = wasSentByBotHoisted;
export const appendAssistantMirrorMessageByIdentity = appendAssistantMirrorMessageByIdentityHoisted;
const getSessionEntry = getSessionEntryHoisted;
export const loadSessionStore = loadSessionStoreHoisted;
export const approveTopicInput = approveTopicInputHoisted;
export const readLatestAssistantTextByIdentity = readLatestAssistantTextByIdentityHoisted;
const resolveStorePath = resolveStorePathHoisted;
export const generateTopicLabel = generateTopicLabelHoisted;
const describeStickerImage = describeStickerImageHoisted;
const resolveAgentDir = resolveAgentDirHoisted;
const resolveHumanDelayConfig = resolveHumanDelayConfigHoisted;
const getAgentScopedMediaLocalRoots = getAgentScopedMediaLocalRootsHoisted;
const resolveChunkMode = resolveChunkModeHoisted;
const getGlobalHookRunner = getGlobalHookRunnerHoisted;

// mock-isolation: Dispatch fixtures control previews without Telegram HTTP I/O.
vi.mock("./draft-stream.js", () => ({
  createTelegramDraftStream: (
    ...args: Parameters<TelegramBotFixtureMocks["createTelegramDraftStream"]>
  ) => telegramDepsForTest.createTelegramDraftStream(...args),
}));

vi.mock("openclaw/plugin-sdk/channel-outbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-outbound")>();
  return {
    ...actual,
    deliverInboundReplyWithMessageSendContext: deliverInboundReplyWithMessageSendContextHoisted,
    createChannelMessageReplyPipeline: (
      ...args: Parameters<TelegramBotFixtureMocks["createChannelMessageReplyPipeline"]>
    ) => telegramDepsForTest.createChannelMessageReplyPipeline(...args),
    deliverStructuredInboundReplyWithMessageSendContext: ({
      plan,
      ...params
    }: Parameters<typeof actual.deliverStructuredInboundReplyWithMessageSendContext>[0]) =>
      deliverInboundReplyWithMessageSendContextHoisted({ ...params, payload: plan.payload }),
  };
});

vi.mock("openclaw/plugin-sdk/plugin-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/plugin-runtime")>();
  return {
    ...actual,
    getGlobalHookRunner: getGlobalHookRunnerHoisted,
  };
});

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  type RunParams = Parameters<typeof actual.runChannelInboundEvent>[0];
  type TestTurn = {
    storePath: string;
    recordInboundSession: Parameters<
      typeof actual.runPreparedInboundReply
    >[0]["recordInboundSession"];
  };
  return {
    ...actual,
    runChannelInboundEvent: async (params: RunParams) => {
      const input = await params.adapter.ingest(params.raw);
      if (!input) {
        return { admission: { kind: "drop" as const, reason: "ingest-null" }, dispatched: false };
      }
      const eventClass = (await params.adapter.classify?.(input)) ?? {
        kind: "message" as const,
        canStartAgentTurn: true,
      };
      const preflight = (await params.adapter.preflight?.(input, eventClass)) ?? {};
      const resolved = await params.adapter.resolveTurn(
        input,
        eventClass,
        "kind" in preflight ? { admission: preflight } : preflight,
      );
      if (!("route" in resolved) || !("delivery" in resolved)) {
        throw new Error("expected assembled Telegram channel turn plan");
      }
      const delivery =
        resolved.delivery as unknown as import("openclaw/plugin-sdk/channel-inbound").ChannelInboundTurnPlan<"provider_message_sending">["delivery"];
      const testTurn = (params.raw as { turn: TestTurn }).turn;
      const result = await actual.runPreparedInboundReply({
        channel: resolved.channel,
        accountId: resolved.accountId,
        routeSessionKey: resolved.route.sessionKey,
        storePath: testTurn.storePath,
        ctxPayload: resolved.ctxPayload,
        recordInboundSession: testTurn.recordInboundSession,
        afterRecord: resolved.afterRecord,
        record: resolved.record,
        history: resolved.history,
        admission: resolved.admission,
        botLoopProtection: resolved.botLoopProtection,
        runDispatch: async () => {
          // This fixture replaces the agent and transcript recorder. Model the
          // recorder callback only after dispatch, never while recording metadata.
          if (resolved.replyOptions?.onApprovedChannelInput) {
            const sessionKey = resolved.ctxPayload.SessionKey ?? resolved.route.sessionKey;
            const stored = (loadSessionStoreHoisted() as Record<string, { sessionId?: string }>)[
              sessionKey
            ];
            const text = approveTopicInputHoisted(
              resolved.ctxPayload.RawBody ?? resolved.ctxPayload.Body ?? "",
            );
            if (stored?.sessionId && text) {
              resolved.replyOptions.onApprovedChannelInput({
                sessionKey,
                sessionId: stored.sessionId,
                text,
                sourceTextUnchanged:
                  text === (resolved.ctxPayload.RawBody ?? resolved.ctxPayload.Body ?? "").trim(),
              });
            }
          }
          const dispatchResult = await dispatchReplyWithBufferedBlockDispatcherHoisted({
            ctx: resolved.ctxPayload,
            cfg: resolved.cfg,
            dispatcherOptions: {
              ...resolved.dispatcherOptions,
              deliver: (payload, info) => {
                const providerInfo = {
                  ...info,
                  onPlatformSendDispatch: async () => undefined,
                  assertPlatformSendAuthorized: () => undefined,
                };
                return delivery.deliverWithProviderMessageSending(payload, providerInfo);
              },
              deliverPrepared: delivery.deliverPreparedWithProviderMessageSending
                ? (plan, info) =>
                    delivery.deliverPreparedWithProviderMessageSending!(plan, {
                      ...info,
                      onPlatformSendDispatch: async () => undefined,
                      assertPlatformSendAuthorized: () => undefined,
                    })
                : undefined,
              onError: delivery.onError,
            },
            toolsAllow: resolved.toolsAllow,
            replyOptions: resolved.replyOptions,
            replyResolver: resolved.replyResolver,
            dispatchReplyFromConfig: resolved.dispatchReplyFromConfig,
          });
          return withTelegramTestSettledReceipt(dispatchResult);
        },
      });
      await params.adapter.onFinalize?.(result);
      return result;
    },
  };
});

vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>();
  return {
    ...actual,
    appendAssistantMirrorMessageByIdentity: appendAssistantMirrorMessageByIdentityHoisted,
    readLatestAssistantTextByIdentity: readLatestAssistantTextByIdentityHoisted,
  };
});

// mock-isolation: Dispatch fixtures choose direct/durable delivery outcomes explicitly.
vi.mock("./bot/delivery.js", () => ({
  deliverReplies: (...args: Parameters<TelegramBotFixtureMocks["deliverReplies"]>) =>
    telegramDepsForTest.deliverReplies(...args),
  deliverStructuredReplies: (
    ...args: Parameters<TelegramBotFixtureMocks["deliverStructuredReplies"]>
  ) => telegramDepsForTest.deliverStructuredReplies(...args),
  emitTelegramMessageSentHooks: (
    ...args: Parameters<TelegramBotFixtureMocks["emitTelegramMessageSentHooks"]>
  ) => telegramDepsForTest.emitTelegramMessageSentHooks(...args),
}));

vi.mock("./bot/delivery.replies.js", () => ({
  deliverReplies: deliverRepliesHoisted,
  deliverStructuredReplies: deliverRepliesHoisted,
}));

vi.mock("./send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send.js")>()),
  buildInlineKeyboard: (await import("./inline-keyboard.js")).buildInlineKeyboard,
  editMessageReplyMarkupTelegram: editMessageReplyMarkupTelegramHoisted,
  editMessageTelegram: editMessageTelegramHoisted,
  reactMessageTelegram: reactMessageTelegramHoisted,
}));

vi.mock("openclaw/plugin-sdk/reply-dispatch-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/reply-dispatch-runtime")>()),
  generateConversationLabel: generateTopicLabelHoisted,
  resolveChunkMode: resolveChunkModeHoisted,
}));

vi.mock("openclaw/plugin-sdk/media-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/media-runtime")>()),
  getAgentScopedMediaLocalRoots: getAgentScopedMediaLocalRootsHoisted,
}));

vi.mock("openclaw/plugin-sdk/agent-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-runtime")>()),
  resolveAgentDir: resolveAgentDirHoisted,
  resolveHumanDelayConfig: resolveHumanDelayConfigHoisted,
}));

vi.mock("./sticker-vision.runtime.js", () => ({
  resolveStickerVisionSupportRuntime: vi.fn(async () => false),
}));

vi.mock("./sticker-cache.js", () => ({
  cacheSticker: vi.fn(),
  describeStickerImage: describeStickerImageHoisted,
}));

let dispatchTelegramMessage: typeof import("./bot-message-dispatch.js").dispatchTelegramMessage;

function unexpectedInboundContextCall(): never {
  throw new Error("Dispatch fixtures do not construct inbound message context");
}

export let telegramDepsForTest: TelegramBotFixtureMocks = {
  ...telegramDirectDeliveryDepsForTest,
  buildChannelInboundEventContext: unexpectedInboundContextCall,
  readAmbientTranscriptWatermarkAsync: unexpectedInboundContextCall,
  readSessionUpdatedAtAsync: unexpectedInboundContextCall,
  recordInboundSession: unexpectedInboundContextCall,
  resolveAmbientTranscriptWatermarkKey: unexpectedInboundContextCall,
  resolveInboundLastRouteSessionKey: unexpectedInboundContextCall,
  resolvePinnedMainDmOwnerFromAllowlist: unexpectedInboundContextCall,
  getRuntimeConfig: loadConfig as TelegramBotFixtureMocks["getRuntimeConfig"],
  resolveStorePath: resolveStorePath as TelegramBotFixtureMocks["resolveStorePath"],
  getSessionEntryAsync: async (params) => getSessionEntry(params),
  readChannelAllowFromStore:
    readChannelAllowFromStore as TelegramBotFixtureMocks["readChannelAllowFromStore"],
  upsertChannelPairingRequest:
    upsertChannelPairingRequest as TelegramBotFixtureMocks["upsertChannelPairingRequest"],
  enqueueRoutedSystemEvent:
    enqueueSystemEvent as TelegramBotFixtureMocks["enqueueRoutedSystemEvent"],
  dispatchReplyWithBufferedBlockDispatcher:
    dispatchReplyWithBufferedBlockDispatcher as TelegramBotFixtureMocks["dispatchReplyWithBufferedBlockDispatcher"],
  buildModelsProviderData:
    buildModelsProviderData as TelegramBotFixtureMocks["buildModelsProviderData"],
  prepareSkillCommandsForAgents:
    prepareSkillCommandsForAgents as TelegramBotFixtureMocks["prepareSkillCommandsForAgents"],
  createChannelMessageReplyPipeline:
    createChannelMessageReplyPipeline as TelegramBotFixtureMocks["createChannelMessageReplyPipeline"],
  wasSentByBot: wasSentByBot as TelegramBotFixtureMocks["wasSentByBot"],
  createTelegramDraftStream:
    createTelegramDraftStream as TelegramBotFixtureMocks["createTelegramDraftStream"],
  deliverReplies: deliverReplies as TelegramBotFixtureMocks["deliverReplies"],
  deliverStructuredReplies: deliverReplies,
  deliverStructuredInboundReplyWithMessageSendContext: ({ plan, ...params }) =>
    deliverInboundReplyWithMessageSendContext({ ...params, payload: plan.payload }),
  emitTelegramMessageSentHooks:
    emitTelegramMessageSentHooks as TelegramBotFixtureMocks["emitTelegramMessageSentHooks"],
  editMessageTelegram: editMessageTelegram as TelegramBotFixtureMocks["editMessageTelegram"],
  recordOutboundMessageForPromptContext:
    recordOutboundMessageForPromptContext as TelegramBotFixtureMocks["recordOutboundMessageForPromptContext"],
};

const defaultTelegramModuleMocks = telegramDepsForTest;

export type TelegramMessageContext = Parameters<typeof dispatchTelegramMessage>[0]["context"];

vi.mock("openclaw/plugin-sdk/runtime-config-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-config-snapshot")>()),
  readRuntimeConfig: (...args: Parameters<TelegramBotFixtureMocks["getRuntimeConfig"]>) =>
    telegramDepsForTest.getRuntimeConfig(...args),
}));

vi.mock("openclaw/plugin-sdk/system-event-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/system-event-runtime")>()),
  enqueueRoutedSystemEvent: (
    ...args: Parameters<TelegramBotFixtureMocks["enqueueRoutedSystemEvent"]>
  ) => telegramDepsForTest.enqueueRoutedSystemEvent(...args),
}));

vi.mock("openclaw/plugin-sdk/models-provider-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/models-provider-runtime")>()),
  buildPreparedModelsProviderData: (
    ...args: Parameters<TelegramBotFixtureMocks["buildModelsProviderData"]>
  ) => telegramDepsForTest.buildModelsProviderData(...args),
}));

vi.mock("openclaw/plugin-sdk/skill-commands-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/skill-commands-runtime")>()),
  prepareSkillCommandsForAgents: (
    ...args: Parameters<TelegramBotFixtureMocks["prepareSkillCommandsForAgents"]>
  ) => telegramDepsForTest.prepareSkillCommandsForAgents(...args),
}));

vi.mock("./sent-message-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sent-message-cache.js")>()),
  wasSentByBot: (...args: Parameters<TelegramBotFixtureMocks["wasSentByBot"]>) =>
    telegramDepsForTest.wasSentByBot(...args),
}));

vi.mock("openclaw/plugin-sdk/session-store-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/session-store-runtime")>()),
  resolveStorePath: (...args: Parameters<TelegramBotFixtureMocks["resolveStorePath"]>) =>
    telegramDepsForTest.resolveStorePath(...args),
  getSessionEntryAsync: (...args: Parameters<TelegramBotFixtureMocks["getSessionEntryAsync"]>) =>
    telegramDepsForTest.getSessionEntryAsync(...args),
  readSessionUpdatedAtAsync: (
    ...args: Parameters<TelegramBotFixtureMocks["readSessionUpdatedAtAsync"]>
  ) => telegramDepsForTest.readSessionUpdatedAtAsync(...args),
  readAmbientTranscriptWatermarkAsync: (
    ...args: Parameters<TelegramBotFixtureMocks["readAmbientTranscriptWatermarkAsync"]>
  ) => telegramDepsForTest.readAmbientTranscriptWatermarkAsync(...args),
  resolveAmbientTranscriptWatermarkKey: (
    ...args: Parameters<TelegramBotFixtureMocks["resolveAmbientTranscriptWatermarkKey"]>
  ) => telegramDepsForTest.resolveAmbientTranscriptWatermarkKey(...args),
}));

vi.mock("openclaw/plugin-sdk/conversation-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/conversation-runtime")>()),
  readChannelAllowFromStore: (
    ...args: Parameters<TelegramBotFixtureMocks["readChannelAllowFromStore"]>
  ) => telegramDepsForTest.readChannelAllowFromStore(...args),
  upsertChannelPairingRequest: (
    ...args: Parameters<TelegramBotFixtureMocks["upsertChannelPairingRequest"]>
  ) => telegramDepsForTest.upsertChannelPairingRequest(...args),
  recordInboundSession: (...args: Parameters<TelegramBotFixtureMocks["recordInboundSession"]>) =>
    telegramDepsForTest.recordInboundSession(...args),
}));

vi.mock("openclaw/plugin-sdk/channel-activity-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-activity-runtime")>()),
  recordChannelActivity: (...args: Parameters<TelegramBotFixtureMocks["recordChannelActivity"]>) =>
    telegramDepsForTest.recordChannelActivity(...args),
}));

vi.mock("openclaw/plugin-sdk/routing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/routing")>()),
  resolveInboundLastRouteSessionKey: (
    ...args: Parameters<TelegramBotFixtureMocks["resolveInboundLastRouteSessionKey"]>
  ) => telegramDepsForTest.resolveInboundLastRouteSessionKey(...args),
}));

vi.mock("openclaw/plugin-sdk/security-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/security-runtime")>()),
  resolvePinnedMainDmOwnerFromAllowlist: (
    ...args: Parameters<TelegramBotFixtureMocks["resolvePinnedMainDmOwnerFromAllowlist"]>
  ) => telegramDepsForTest.resolvePinnedMainDmOwnerFromAllowlist(...args),
}));

vi.mock("./outbound-message-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./outbound-message-context.js")>()),
  recordOutboundMessageForPromptContext: (
    ...args: Parameters<TelegramBotFixtureMocks["recordOutboundMessageForPromptContext"]>
  ) => telegramDepsForTest.recordOutboundMessageForPromptContext(...args),
}));

let testState: OpenClawTestState;

async function resetTelegramDispatchTestState() {
  telegramDepsForTest = defaultTelegramModuleMocks;
  testState = await createOpenClawTestState({ label: "telegram-dispatch", layout: "state-only" });
  resetPluginStateStoreForTests({ closeDatabase: false });
  setTelegramPluginStateRuntimeForTests();
  createTelegramDraftStream.mockReset();
  dispatchReplyWithBufferedBlockDispatcher.mockReset();
  emitTelegramMessageSentHooks.mockReset();
  recordOutboundMessageForPromptContext.mockReset();
  loadConfig.mockReset();
  upsertChannelPairingRequest.mockReset();
  buildModelsProviderData.mockReset();
  createChannelMessageReplyPipeline.mockReset();
  appendAssistantMirrorMessageByIdentity.mockReset();
  readLatestAssistantTextByIdentity.mockReset();
  getSessionEntry.mockReset();
  getAgentScopedMediaLocalRoots.mockClear();
  resolveChunkMode.mockClear();
  loadConfig.mockReturnValue({});
  dispatchReplyWithBufferedBlockDispatcher.mockResolvedValue({
    queuedFinal: false,
    counts: { block: 0, final: 0, tool: 0 },
  });
  deliverReplies
    .mockReset()
    .mockImplementation(
      async (params: Parameters<NonNullable<TelegramBotFixtureMocks["deliverReplies"]>>[0]) => {
        params.onMediaAccepted?.(
          params.replies.flatMap((payload) => resolveSendableOutboundReplyParts(payload).mediaUrls),
        );
        return { delivered: true };
      },
    );
  deliverInboundReplyWithMessageSendContext.mockReset().mockResolvedValue({
    status: "unsupported",
    reason: "missing_outbound_handler",
  });
  emitTelegramMessageSentHooks.mockResolvedValue(undefined);
  recordOutboundMessageForPromptContext.mockResolvedValue(true);
  editMessageTelegram.mockReset().mockResolvedValue({ ok: true });
  editMessageReplyMarkupTelegram.mockReset().mockResolvedValue({ ok: true });
  reactMessageTelegram.mockReset().mockResolvedValue(true);
  readChannelAllowFromStore.mockReset().mockResolvedValue([]);
  upsertChannelPairingRequest.mockResolvedValue({
    code: "PAIRCODE",
    created: true,
  });
  enqueueSystemEvent.mockReset().mockResolvedValue(undefined);
  prepareSkillCommandsForAgents.mockReset().mockResolvedValue([]);
  createChannelMessageReplyPipeline.mockReturnValue({
    responsePrefix: undefined,
    responsePrefixContextProvider: () => ({ identityName: undefined }),
    resolveResponsePrefix: () => undefined,
    onModelSelected: () => undefined,
  });
  wasSentByBot.mockReset().mockReturnValue(false);
  resolveStorePath.mockReset().mockReturnValue(testState.path("sessions.json"));
  readLatestAssistantTextByIdentity.mockResolvedValue(undefined);
  appendAssistantMirrorMessageByIdentity.mockResolvedValue({
    ok: true,
    messageId: "m1",
  });
  loadSessionStore.mockReset().mockReturnValue({});
  approveTopicInput.mockReset().mockImplementation((raw) => raw);
  getSessionEntry.mockImplementation(
    ({ sessionKey }: { sessionKey: string }) =>
      (loadSessionStore() as Record<string, unknown>)[sessionKey],
  );
  generateTopicLabel.mockReset().mockResolvedValue("Topic label");
  describeStickerImage.mockReset().mockResolvedValue(null);
  resolveAgentDir.mockReset().mockReturnValue("/tmp/agent");
  resolveHumanDelayConfig.mockReset().mockReturnValue(undefined);
  getGlobalHookRunner.mockReset().mockReturnValue(null);
}

async function cleanupTelegramDispatchTestState() {
  clearTelegramRuntime();
  resetPluginStateStoreForTests();
  await testState.cleanup();
}

const createDraftStream = (messageId?: number) => createTestDraftStream({ messageId });

export function setupDraftStreams(params?: {
  answerMessageId?: number;
  reasoningMessageId?: number;
}) {
  const answerDraftStream = createDraftStream(params?.answerMessageId);
  const reasoningDraftStream = createDraftStream(params?.reasoningMessageId);
  createTelegramDraftStream
    .mockImplementationOnce(() => answerDraftStream)
    .mockImplementationOnce(() => reasoningDraftStream);
  return { answerDraftStream, reasoningDraftStream };
}

export function mockDefaultSessionEntry(entry: Record<string, unknown> = { sessionId: "s1" }) {
  loadSessionStore.mockReturnValue({
    "agent:default:telegram:direct:123": {
      updatedAt: 1,
      ...entry,
    },
  });
}

function expectRecordFields(record: unknown, expected: Record<string, unknown>) {
  if (!record || typeof record !== "object") {
    throw new Error("Expected record");
  }
  const actual = record as Record<string, unknown>;
  for (const [key, value] of Object.entries(expected)) {
    expect(actual[key]).toEqual(value);
  }
  return actual;
}

function mockCallArg(mock: ReturnType<typeof vi.fn>) {
  const call = mock.mock.calls[0];
  if (!call) {
    throw new Error("Expected mock call 0");
  }
  return call[0];
}

export function expectDraftStreamParams(expected: Record<string, unknown>) {
  return expectRecordFields(mockCallArg(createTelegramDraftStream), expected);
}

export function expectDeliveredReply(index: number, expected: Record<string, unknown>) {
  const params = expectRecordFields(mockCallArg(deliverReplies), {});
  const replies = params.replies as Array<unknown> | undefined;
  if (!Array.isArray(replies)) {
    throw new Error("Expected delivered replies array");
  }
  return expectRecordFields(replies[index], expected);
}

export function createContext(overrides?: Partial<TelegramMessageContext>): TelegramMessageContext {
  const base = {
    ctxPayload: { SessionKey: "agent:default:telegram:direct:123" },
    primaryCtx: { message: { chat: { id: 123, type: "private" } } },
    msg: {
      chat: { id: 123, type: "private" },
      message_id: 456,
      message_thread_id: 777,
    },
    chatId: 123,
    isGroup: false,
    groupConfig: undefined,
    resolvedThreadId: undefined,
    replyThreadId: 777,
    threadSpec: { id: 777, scope: "dm" },
    historyKey: undefined,
    historyLimit: 0,
    route: { agentId: "default", accountId: "default" },
    skillFilter: undefined,
    sendTyping: vi.fn(),
    sendRecordVoice: vi.fn(),
    sendChatActionHandler: { sendChatAction: vi.fn(async () => undefined) },
    ackReactionPromise: null,
  } as unknown as TelegramMessageContext;
  base.turn = {
    // Prepared turns also read pending-delivery state before entering the mocked producer.
    storePath: testState.path("sessions.json"),
    recordInboundSession: vi.fn(async () => undefined),
    record: {
      onRecordError: vi.fn(),
    },
  } as unknown as TelegramMessageContext["turn"];

  return {
    ...base,
    ...overrides,
    // Merge nested fields when overrides provide partial objects.
    primaryCtx: {
      ...(base.primaryCtx as object),
      ...(overrides?.primaryCtx ? (overrides.primaryCtx as object) : null),
    } as TelegramMessageContext["primaryCtx"],
    msg: {
      ...(base.msg as object),
      ...(overrides?.msg ? (overrides.msg as object) : null),
    } as TelegramMessageContext["msg"],
    route: {
      ...(base.route as object),
      ...(overrides?.route ? (overrides.route as object) : null),
    } as TelegramMessageContext["route"],
  };
}

export function createStatusReactionController() {
  return {
    setQueued: vi.fn(),
    setThinking: vi.fn(async () => {}),
    setTool: vi.fn(async () => {}),
    setCompacting: vi.fn(async () => {}),
    cancelPending: vi.fn(),
    setError: vi.fn(async () => {}),
    setDone: vi.fn(async () => {}),
    restoreInitial: vi.fn(async () => {}),
  } satisfies NonNullable<TelegramMessageContext["statusReactionController"]>;
}

export function createDirectSessionPayload(): TelegramMessageContext["ctxPayload"] {
  return {
    SessionKey: "agent:test:telegram:direct:123",
    ChatType: "direct",
  } as TelegramMessageContext["ctxPayload"];
}

export function createBot(): Bot {
  return {
    api: {
      sendMessage: vi.fn(async (_chatId, _text, params) => ({
        message_id: typeof params?.message_thread_id === "number" ? params.message_thread_id : 1001,
      })),
      editMessageText: vi.fn(async () => ({ message_id: 1001 })),
      deleteMessage: vi.fn().mockResolvedValue(true),
      editForumTopic: vi.fn().mockResolvedValue(true),
    },
  } as unknown as Bot;
}

function createRuntime(): Parameters<typeof dispatchTelegramMessage>[0]["runtime"] {
  return {
    log: vi.fn(),
    error: vi.fn(),
    exit: () => {
      throw new Error("exit");
    },
  };
}

export async function dispatchWithContext(params: {
  context: TelegramMessageContext;
  cfg?: Parameters<typeof dispatchTelegramMessage>[0]["cfg"];
  telegramCfg?: Parameters<typeof dispatchTelegramMessage>[0]["telegramCfg"];
  streamMode?: Parameters<typeof dispatchTelegramMessage>[0]["streamMode"];
  moduleMocks?: TelegramBotFixtureMocks;
  bot?: Bot;
  replyToMode?: Parameters<typeof dispatchTelegramMessage>[0]["replyToMode"];
  retryDispatchErrors?: boolean;
  suppressFailureFallback?: boolean;
  turnAdoptionLifecycle?: Parameters<typeof dispatchTelegramMessage>[0]["turnAdoptionLifecycle"];
}) {
  const bot = params.bot ?? createBot();
  telegramDepsForTest = params.moduleMocks ?? defaultTelegramModuleMocks;
  return await dispatchTelegramMessage({
    context: params.context,
    bot,
    cfg: params.cfg ?? {},
    runtime: createRuntime(),
    replyToMode: params.replyToMode ?? "first",
    streamMode: params.streamMode ?? "partial",
    textLimit: 4096,
    telegramCfg: params.telegramCfg ?? {},
    opts: { token: "token" },
    retryDispatchErrors: params.retryDispatchErrors,
    suppressFailureFallback: params.suppressFailureFallback,
    turnAdoptionLifecycle: params.turnAdoptionLifecycle,
  });
}

export function createReasoningStreamContext(): TelegramMessageContext {
  const sessionKey = "agent:default:telegram:direct:123";
  loadSessionStore.mockReturnValue({
    [sessionKey]: { reasoningLevel: "stream" },
  });
  return createContext({
    ctxPayload: { SessionKey: sessionKey } as unknown as TelegramMessageContext["ctxPayload"],
  });
}

export function describeTelegramDispatch(name: string, registerTests: () => void): void {
  describe(name, () => {
    beforeAll(async () => {
      // Dependency factories capture mocks initialized by this harness before the runtime loads.
      ({ dispatchTelegramMessage } = await import("./bot-message-dispatch.js"));
    });
    beforeEach(resetTelegramDispatchTestState);
    afterEach(cleanupTelegramDispatchTestState);
    registerTests();
  });
}

// Await only the topic queue for this dispatch, including follow-ups enqueued while it runs.
export async function dispatchAndDrainNaming(
  input: Parameters<typeof dispatchWithContext>[0],
  options?: { requireEnqueued?: boolean },
) {
  const key = JSON.stringify([
    resolveTelegramTopicNameCacheScope({
      cfg: input.cfg ?? {},
      accountId: input.context.accountId,
      direct: true,
    }),
    input.context.chatId,
    input.context.threadSpec?.id,
  ]);
  const enqueue = vi.spyOn(KeyedAsyncQueue.prototype, "enqueue");
  let matched = 0;
  const failures: unknown[] = [];
  try {
    try {
      await dispatchWithContext(input);
    } catch (error) {
      failures.push(error);
    }
    for (const [idx, [queuedKey]] of enqueue.mock.calls.entries()) {
      if (queuedKey === key) {
        const task = enqueue.mock.results[idx];
        if (task?.type === "return") {
          matched += 1;
          try {
            await task.value;
          } catch (error) {
            failures.push(error);
          }
        }
      }
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Telegram dispatch and topic naming failed");
    }
    if (options?.requireEnqueued && matched === 0) {
      throw new Error("Expected the dispatch to enqueue its topic naming task");
    }
  } finally {
    enqueue.mockRestore();
  }
}
