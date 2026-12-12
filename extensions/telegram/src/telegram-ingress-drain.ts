import type { Message } from "grammy/types";
import {
  createChannelIngressMonitor,
  DEFAULT_INGRESS_ADOPTION_STALL_MS,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
  type ChannelIngressQueueRecord,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { clampPositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  fitsTelegramCallbackData,
  hasTelegramApprovalCallbackPrefix,
  parseTelegramApprovalCallbackData,
} from "./approval-callback-data.js";
import type { TelegramBotInfo } from "./bot-info.js";
import {
  recordTelegramUpdateReceivedAt,
  runWithTelegramSpooledReplayUpdate,
  type TelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import {
  getCachedTelegramForumFlag,
  resolveTelegramForumThreadId,
  resolveTelegramMessageForumFlagHint,
  resolveTelegramMessageThreadSpec,
} from "./bot/helpers.js";
import {
  adoptTelegramDmTopicUpdate,
  createTelegramDmTopicAdoptState,
  readTelegramAdoptedDmThreadId,
  restoreTelegramAdoptedDmThreadId,
} from "./dm-topic-adopt.js";
import {
  getPreparedTelegramPollAnswer,
  isEligibleTelegramPollAnswerUpdate,
  prepareTelegramPollAnswerContextAsync,
  recordPreparedTelegramPollAnswer,
  settleTelegramPollAnswerContext,
} from "./poll-answer-context.js";
import { hasTelegramQuestionCallbackPrefix } from "./question-callback-data.js";
import { getTelegramSequentialKey } from "./sequential-key.js";
import { normalizeTelegramStateAccountId } from "./state-account-id.js";
import {
  resolveTelegramIngressNonRetryableFailure,
  TelegramCallbackProcessingError,
} from "./telegram-ingress-non-retryable.js";
import { resolveTelegramUpdateId, telegramQueueEventId } from "./telegram-ingress-spool.js";
import {
  TelegramIngressPayloadError,
  TELEGRAM_SPOOLED_UPDATE_PAYLOAD_VERSION,
  type TelegramSpooledUpdatePayload,
} from "./telegram-ingress-spool.payload.js";
import { createShouldSupersedeTelegramSpooledPending } from "./telegram-ingress-supersede.js";
import {
  getPreparedTelegramWidgetQuery,
  prepareTelegramWidgetQueryContextAsync,
  recordPreparedTelegramWidgetQuery,
} from "./widgets/widget-query-context.js";

const TELEGRAM_SPOOLED_HANDLER_TIMEOUT_ENV = "OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS";
const TELEGRAM_SPOOLED_DRAIN_START_LIMIT = 100;
const TELEGRAM_SPOOLED_DRAIN_SCAN_LIMIT = TELEGRAM_SPOOLED_DRAIN_START_LIMIT * 10;
const TELEGRAM_SPOOLED_DRAIN_POLL_INTERVAL_MS = 500;

export function resolveTelegramAdoptionStallTimeoutMs(params: {
  configured?: number;
  env?: NodeJS.ProcessEnv;
}): number {
  const candidates = [
    params.configured,
    Number(params.env?.[TELEGRAM_SPOOLED_HANDLER_TIMEOUT_ENV]),
  ];
  for (const candidate of candidates) {
    const timeoutMs = clampPositiveTimerTimeoutMs(candidate);
    if (timeoutMs !== undefined) {
      return timeoutMs;
    }
  }
  return DEFAULT_INGRESS_ADOPTION_STALL_MS;
}

function telegramSpooledLaneKey(update: unknown, botInfo?: TelegramBotInfo): string {
  return getTelegramSequentialKey({
    update: update as Parameters<typeof getTelegramSequentialKey>[0]["update"],
    ...(botInfo ? { me: botInfo } : {}),
  });
}

function getTelegramLegacyLaneReadFilter(laneKey: string) {
  const match = /^(telegram:-?\d+)(?::(?:topic:\d+|approval|control))?$/.exec(laneKey);
  const baseLaneKey = match?.[1];
  if (!baseLaneKey) {
    return {};
  }
  // Telegram migrates old rows only between a chat's base and topic lanes. The
  // drain rechecks these candidates against canReconcileTelegramLegacyLane.
  return {
    laneKeyAliases: [baseLaneKey],
    laneKeyPrefixes: [`${baseLaneKey}:topic:`],
  };
}

function requireTelegramSpooledUpdateId(update: unknown): number {
  const updateId = resolveTelegramUpdateId(update);
  if (updateId === null) {
    throw new TelegramIngressPayloadError("Telegram spooled update is missing numeric update_id.");
  }
  return updateId;
}

function inspectTelegramSpooledUpdate(
  update: unknown,
  botInfo?: TelegramBotInfo,
  claimedLaneKey?: string,
) {
  const updateId = requireTelegramSpooledUpdateId(update);
  const derivedLaneKey = telegramSpooledLaneKey(update, botInfo);
  const preservePreIdentityControlLane =
    botInfo !== undefined &&
    claimedLaneKey?.endsWith(":control") === true &&
    claimedLaneKey !== derivedLaneKey &&
    claimedLaneKey === telegramSpooledLaneKey(update);
  return {
    eventId: telegramQueueEventId(updateId),
    // Admission can precede getMe(). Preserve only the exact control lane that
    // the same payload derived before identity became available.
    laneKey: preservePreIdentityControlLane ? claimedLaneKey : derivedLaneKey,
  };
}

function isNonemptyTelegramCallbackValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function canReconcileTelegramLegacyLane(params: {
  record: ChannelIngressQueueRecord<TelegramSpooledUpdatePayload>;
  storedLaneKey: string;
  derivedLaneKey: string;
  accountId: string;
  botInfo?: TelegramBotInfo;
}): boolean {
  if (
    params.record.channelId !== "telegram" ||
    params.record.accountId !== normalizeTelegramStateAccountId(params.accountId)
  ) {
    return false;
  }
  const update = params.record.payload.update;
  if (!update || typeof update !== "object") {
    return false;
  }
  type TelegramLaneMessage = {
    chat?: { id?: unknown; is_forum?: unknown; type?: unknown };
    business_connection_id?: unknown;
    date?: unknown;
    direct_messages_topic?: unknown;
    from?: { id?: unknown; is_bot?: unknown };
    guest_query_id?: unknown;
    message_id?: unknown;
    message_thread_id?: unknown;
    is_topic_message?: unknown;
    sender_chat?: unknown;
  };
  type TelegramLaneCallback = {
    id?: unknown;
    data?: unknown;
    chat_instance?: unknown;
    inline_message_id?: unknown;
    from?: { id?: unknown; is_bot?: unknown };
    message?: TelegramLaneMessage;
  };
  const candidate = update as {
    message?: TelegramLaneMessage;
    edited_message?: TelegramLaneMessage;
    channel_post?: TelegramLaneMessage;
    edited_channel_post?: TelegramLaneMessage;
    callback_query?: TelegramLaneCallback;
  };
  const callback = candidate.callback_query;
  if (callback !== undefined) {
    if (!callback || typeof callback !== "object") {
      return false;
    }
    const senderId = callback.from?.id;
    const callbackMessage = callback.message;
    if (
      candidate.message !== undefined ||
      candidate.edited_message !== undefined ||
      candidate.channel_post !== undefined ||
      candidate.edited_channel_post !== undefined ||
      !isNonemptyTelegramCallbackValue(callback.id) ||
      !isNonemptyTelegramCallbackValue(callback.data) ||
      !fitsTelegramCallbackData(callback.data) ||
      !isNonemptyTelegramCallbackValue(callback.chat_instance) ||
      callback.inline_message_id !== undefined ||
      !isPositiveSafeInteger(senderId) ||
      callback.from?.is_bot !== false ||
      !params.botInfo ||
      callbackMessage?.from?.id !== params.botInfo.id ||
      callbackMessage.from.is_bot !== true ||
      callbackMessage.business_connection_id !== undefined ||
      callbackMessage.guest_query_id !== undefined ||
      callbackMessage.sender_chat !== undefined ||
      callbackMessage.direct_messages_topic !== undefined ||
      !isPositiveSafeInteger(callbackMessage.date) ||
      !isPositiveSafeInteger(callbackMessage.message_id)
    ) {
      return false;
    }
  }
  const message =
    candidate.message ??
    candidate.edited_message ??
    candidate.channel_post ??
    candidate.edited_channel_post ??
    callback?.message;
  if (message == null) {
    return false;
  }
  const chatId = message?.chat?.id;
  const chatType = message?.chat?.type;
  const threadId = message?.message_thread_id;
  const callbackData = typeof callback?.data === "string" ? callback.data : undefined;
  const typedApproval = parseTelegramApprovalCallbackData(callbackData);
  const isPrivateChat = chatType === "private" && typeof chatId === "number" && chatId > 0;
  const isGroupChat =
    (chatType === "group" || chatType === "supergroup") && typeof chatId === "number" && chatId < 0;
  const hasValidThreadId = isPositiveSafeInteger(threadId);
  const chatTypeHint =
    chatType === "channel" ||
    chatType === "group" ||
    chatType === "private" ||
    chatType === "supergroup"
      ? chatType
      : undefined;
  const forumFlag =
    resolveTelegramMessageForumFlagHint({
      chatType: chatTypeHint,
      isForum: typeof message.chat?.is_forum === "boolean" ? message.chat.is_forum : undefined,
      isTopicMessage:
        typeof message.is_topic_message === "boolean" ? message.is_topic_message : undefined,
    }) ?? (typeof chatId === "number" ? getCachedTelegramForumFlag(chatId) : undefined);
  const isForumGroup = isGroupChat && forumFlag === true;
  if (typeof chatId !== "number" || !Number.isSafeInteger(chatId)) {
    return false;
  }
  const baseLaneKey = `telegram:${chatId}`;
  if (
    callback === undefined &&
    params.derivedLaneKey === `${baseLaneKey}:control` &&
    telegramSpooledLaneKey(update, params.botInfo) === params.derivedLaneKey
  ) {
    if (
      (!isPrivateChat && !isGroupChat && !(chatType === "channel" && chatId < 0)) ||
      (threadId !== undefined && !hasValidThreadId)
    ) {
      return false;
    }
    // Reuse the topic owner: channel Direct Messages use direct_messages_topic,
    // not message_thread_id. Authorization still runs in the replayed handler.
    // SAFETY: The resolver reads the validated chat/thread fields and parses direct-message IDs itself.
    const thread = resolveTelegramMessageThreadSpec(message as Message, forumFlag);
    const topicLaneKey = thread.id === undefined ? undefined : `${baseLaneKey}:topic:${thread.id}`;
    return params.storedLaneKey === baseLaneKey || params.storedLaneKey === topicLaneKey;
  }
  if (
    (typedApproval ? !isPrivateChat && !isGroupChat : !isPrivateChat && !isForumGroup) ||
    (!typedApproval && !hasValidThreadId && !isForumGroup) ||
    (typedApproval && threadId !== undefined && !hasValidThreadId)
  ) {
    return false;
  }
  const legacyThreadId = isGroupChat
    ? resolveTelegramForumThreadId({
        isForum: forumFlag,
        messageThreadId: hasValidThreadId ? threadId : undefined,
      })
    : hasValidThreadId
      ? threadId
      : undefined;
  const topicLaneKey = legacyThreadId ? `${baseLaneKey}:topic:${legacyThreadId}` : undefined;
  const canonicalLaneKey = typedApproval
    ? `${baseLaneKey}:approval`
    : isForumGroup || params.botInfo?.has_topics_enabled === true
      ? topicLaneKey
      : baseLaneKey;
  const previousLaneKey = canonicalLaneKey === baseLaneKey ? topicLaneKey : baseLaneKey;

  // Signed releases stored typed approvals in ordinary chat/forum lanes. Admit only a
  // valid, authenticated owner callback into its dedicated privileged lane.
  return (
    (typedApproval
      ? params.storedLaneKey === baseLaneKey || params.storedLaneKey === topicLaneKey
      : !hasTelegramApprovalCallbackPrefix(callbackData) &&
        !hasTelegramQuestionCallbackPrefix(callbackData) &&
        params.storedLaneKey === previousLaneKey) &&
    params.derivedLaneKey === canonicalLaneKey &&
    telegramSpooledLaneKey(update, params.botInfo) === canonicalLaneKey
  );
}

type TelegramIngressDrainLifecycle = Omit<
  ChannelIngressMonitorLifecycle,
  "admission" | "onFailed" | "onCancelled"
> & {
  onFailed: (error: unknown) => void | Promise<void>;
  onCancelled: () => void | Promise<void>;
};

type TelegramIngressDrainDispatch = (
  update: unknown,
  lifecycle: TelegramIngressDrainLifecycle,
) => Promise<TelegramMessageProcessingResult | void> | TelegramMessageProcessingResult | void;

type CreateTelegramIngressMonitorParams = {
  queue: ChannelIngressQueue<TelegramSpooledUpdatePayload>;
  /** Read committed policy for every supersession decision, including after reconnect. */
  getConfig: () => OpenClawConfig;
  accountId: string;
  botInfo?: TelegramBotInfo;
  adoptionStallTimeoutMs?: number;
  pollIntervalMs?: number;
  dispatch: TelegramIngressDrainDispatch;
  onDurableAdmission?: (update: unknown, context: { isNew: boolean }) => void | Promise<void>;
  /** Called after a spooled update is dead-lettered, with the decoded update. */
  onDeadLetter?: (
    update: unknown,
    failure: { reason: string; message: string },
    signal: AbortSignal,
  ) => Promise<void>;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
  abortSignal?: AbortSignal;
};

/**
 * Shared polling/webhook monitor over Telegram's channel-owned durable spool.
 *
 * The transports keep durable admission because offset advancement and webhook
 * acknowledgement depend on that exact boundary; requestDrain() bridges the
 * committed spool append into the shared pump.
 */
export function createTelegramIngressMonitor(params: CreateTelegramIngressMonitorParams) {
  const onDeadLetter = params.onDeadLetter;
  // Client-created DM topic adoption belongs to this account's ingress owner.
  const dmTopicAdoptState = createTelegramDmTopicAdoptState();
  const inspect: Parameters<typeof createChannelIngressMonitor>[0]["inspect"] = (update, context) =>
    inspectTelegramSpooledUpdate(
      update,
      params.botInfo,
      context.phase === "claim" ? context.claimedLaneKey : undefined,
    );
  const restoreSpooledUpdate = (payload: TelegramSpooledUpdatePayload): unknown => {
    const update = payload.update;
    restoreTelegramAdoptedDmThreadId(update, payload.adoptedDmThreadId);
    return update;
  };
  return createChannelIngressMonitor<
    unknown,
    TelegramSpooledUpdatePayload,
    TelegramSpooledUpdatePayload
  >({
    queue: params.queue,
    inspect,
    inspectAsync: async (update, context) => {
      if (context.phase === "admission") {
        // Decide before lane derivation so the adopted topic owns the lane.
        adoptTelegramDmTopicUpdate(update, dmTopicAdoptState);
        if (isEligibleTelegramPollAnswerUpdate(update)) {
          await prepareTelegramPollAnswerContextAsync({ update, accountId: params.accountId });
        }
      }
      if (context.phase === "admission" && typeof update === "object" && update !== null) {
        await prepareTelegramWidgetQueryContextAsync({ update, accountId: params.accountId });
      }
      return inspect(update, context);
    },
    reuseAdmissionFactsForFreshClaims: true,
    payload: {
      version: TELEGRAM_SPOOLED_UPDATE_PAYLOAD_VERSION,
      serialize: (update, { receivedAt }) => {
        const updateId = requireTelegramSpooledUpdateId(update);
        const preparedPollAnswer =
          typeof update === "object" && update !== null
            ? getPreparedTelegramPollAnswer(update)
            : undefined;
        const adoptedDmThreadId = readTelegramAdoptedDmThreadId(update);
        const preparedWidgetQuery =
          typeof update === "object" && update !== null
            ? getPreparedTelegramWidgetQuery(update)
            : undefined;
        return {
          version: TELEGRAM_SPOOLED_UPDATE_PAYLOAD_VERSION,
          updateId,
          receivedAt,
          update,
          ...(preparedPollAnswer ? { preparedPollAnswer } : {}),
          ...(adoptedDmThreadId === undefined ? {} : { adoptedDmThreadId }),
          ...(preparedWidgetQuery ? { preparedWidgetQuery } : {}),
        };
      },
      deserialize: (payload) => {
        const update = restoreSpooledUpdate(payload);
        if (typeof update === "object" && update !== null) {
          recordTelegramUpdateReceivedAt(update, payload.receivedAt);
          if (payload.preparedPollAnswer) {
            recordPreparedTelegramPollAnswer(update, payload.preparedPollAnswer);
          }
          if (payload.preparedWidgetQuery) {
            recordPreparedTelegramWidgetQuery(update, payload.preparedWidgetQuery);
          }
        }
        return update;
      },
      encode: ({ body }) => body,
      decode: (payload) => ({ version: payload.version, body: payload }),
      createClaimError: (kind, claim) =>
        new TelegramIngressPayloadError(
          kind === "invalid-version"
            ? `Telegram ingress row ${claim.id} has an unsupported payload version.`
            : `Telegram ingress row ${claim.id} changed update identity.`,
        ),
    },
    deliver: async (update, lifecycle) => {
      const isCallback = isRecord(update) && isRecord(update.callback_query);
      const wrapFailure = (error: unknown) =>
        isCallback ? new TelegramCallbackProcessingError(error) : error;
      // The monitor supplies both callbacks; optional public fields preserve
      // structural compatibility for channel lifecycles that do not need them.
      const ingressLifecycle = lifecycle as TelegramIngressDrainLifecycle;
      const telegramLifecycle: TelegramIngressDrainLifecycle = {
        ...ingressLifecycle,
        onFailed: (error) => ingressLifecycle.onFailed(wrapFailure(error)),
      };
      try {
        const result = await runWithTelegramSpooledReplayUpdate(
          update as object,
          async () => {
            await settleTelegramPollAnswerContext({
              update: update as object,
              accountId: params.accountId,
            });
            return await params.dispatch(update, telegramLifecycle);
          },
          telegramLifecycle,
        );
        // A participant owns durable disposition; frame outcomes apply only
        // to handlers that did not create one.
        const participant = result.deferredWork;
        if (participant) {
          const settleAfterOwnerAbort = async (error?: unknown) => {
            // A lost owner did not finish a delivery attempt. Preserve only the
            // rollback failure for which replay is unsafe after a dispatch key
            // committed but could not be removed.
            if (
              error !== undefined &&
              resolveTelegramIngressNonRetryableFailure(error)?.reason ===
                "dispatch-dedupe-rollback-failed"
            ) {
              await telegramLifecycle.onFailed(error);
              return;
            }
            await telegramLifecycle.onCancelled();
          };
          // Two-arg then: the rejection arm must observe only a participant.task
          // rejection. Chaining it as .catch would also swallow onFailed/onAdopted
          // settlement errors and re-drive them through onFailed with an
          // infrastructure error — applying the wrong disposition, or silently
          // discarding a wedged tombstone once the phase moved past pre-adoption.
          void participant.task
            .then(
              async (terminal) => {
                if (participant.wasOwnerAbortedWhilePending() && terminal.kind !== "completed") {
                  await settleAfterOwnerAbort(
                    terminal.kind === "failed-retryable" ? terminal.error : undefined,
                  );
                  return;
                }
                if (terminal.kind === "failed-retryable") {
                  await telegramLifecycle.onFailed(terminal.error);
                  return;
                }
                if (terminal.kind === "dropped") {
                  if (telegramLifecycle.onDropped) {
                    await telegramLifecycle.onDropped(terminal.reason);
                  } else {
                    await telegramLifecycle.onAbandoned();
                  }
                  return;
                }
                await lifecycle.onAdopted();
              },
              async (error: unknown) => {
                if (participant.wasOwnerAbortedWhilePending()) {
                  await settleAfterOwnerAbort(error);
                  return;
                }
                await telegramLifecycle.onFailed(
                  error instanceof Error ? error : new Error(String(error)),
                );
              },
            )
            .catch((error: unknown) => {
              params.onLog?.(
                `telegram ingress: deferred settlement failed for update ${
                  resolveTelegramUpdateId(update) ?? "unknown"
                }: ${String(error)}`,
              );
            });
          return { kind: "deferred" };
        }
        const outcome = result.value;
        if (outcome?.kind === "failed-retryable") {
          return { kind: "failed-retryable", error: wrapFailure(outcome.error) };
        }
        if (outcome?.kind === "dropped") {
          if (!lifecycle.onDropped) {
            return { kind: "failed-retryable", error: new Error("terminal drop is unsupported") };
          }
          await lifecycle.onDropped(outcome.reason);
          return { kind: "transferred" };
        }
        // A dispatched update that records no outcome and defers no participant
        // was consumed silently; completing here tombstones the spool row with
        // attempts=0 and no trace, so keep a diagnostic trail for regressions.
        if (!outcome) {
          params.onLog?.(
            `telegram ingress: update ${resolveTelegramUpdateId(update) ?? "unknown"} completed without a recorded processing outcome`,
          );
        }
        await lifecycle.onAdopted();
        return { kind: "completed" };
      } catch (error) {
        return { kind: "failed-retryable", error: wrapFailure(error) };
      }
    },
    pollIntervalMs: params.pollIntervalMs ?? TELEGRAM_SPOOLED_DRAIN_POLL_INTERVAL_MS,
    retention: {
      completedMaxEntries: 1_000,
      failedMaxEntries: 1_000,
    },
    drain: {
      deferredLaneOccupancy: "release",
      adoptionStallTimeoutMs: params.adoptionStallTimeoutMs ?? DEFAULT_INGRESS_ADOPTION_STALL_MS,
      orderBy: "id",
      scanLimit: TELEGRAM_SPOOLED_DRAIN_SCAN_LIMIT,
      startLimit: TELEGRAM_SPOOLED_DRAIN_START_LIMIT,
      resolveNonRetryableFailure: resolveTelegramIngressNonRetryableFailure,
      ...(onDeadLetter
        ? {
            onDeadLetter: (record, failure, signal) =>
              onDeadLetter(restoreSpooledUpdate(record.payload), failure, signal),
          }
        : {}),
      shouldSupersedePending: createShouldSupersedeTelegramSpooledPending({
        getConfig: params.getConfig,
        accountId: params.accountId,
        ...(params.botInfo?.username ? { botUsername: params.botInfo.username } : {}),
      }),
      deriveLaneKey: (record) =>
        telegramSpooledLaneKey(restoreSpooledUpdate(record.payload), params.botInfo),
      reconcileStoredLaneKey: (record, storedLaneKey, derivedLaneKey) =>
        canReconcileTelegramLegacyLane({
          record,
          storedLaneKey,
          derivedLaneKey,
          accountId: params.accountId,
          botInfo: params.botInfo,
        }),
      getReconciliationLaneReadFilter: getTelegramLegacyLaneReadFilter,
      ...(params.onLog ? { onLog: params.onLog } : {}),
    },
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    deferredClaims: "wait-on-stop",
    admissionMode: "while-running",
    createStoppedError: () => new Error("Telegram ingress monitor is stopped."),
    ...(params.onDurableAdmission ? { onDurableAdmission: params.onDurableAdmission } : {}),
    ...(params.onError ? { onError: params.onError } : {}),
  });
}
