import { GrammyError, HttpError, type Bot, type Transformer } from "grammy";
import {
  computeBackoff,
  sleepWithAbort,
  type BackoffPolicy,
} from "openclaw/plugin-sdk/runtime-env";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { TELEGRAM_CHAT_ACTION_INTERVAL_MS } from "./chat-action-timing.js";
import { isRetryableTelegramApiError, readTelegramRetryAfterMs } from "./network-errors.js";

type ChatAction = Parameters<Bot["api"]["sendChatAction"]>[1];

type TelegramSendChatActionParams = Parameters<Bot["api"]["sendChatAction"]>[2];

class TelegramChatActionCooldownError extends Error {}

export type TelegramSendChatActionHandler = {
  sendChatAction: (
    chatId: number | string,
    action: ChatAction,
    threadParams?: TelegramSendChatActionParams,
  ) => Promise<void>;
  getNextAllowedDelayMs?: (
    chatId: number | string,
    action: ChatAction,
    threadParams?: TelegramSendChatActionParams,
  ) => number | undefined;
  isSuspended: () => boolean;
  reset: () => void;
};

type CreateTelegramSendChatActionHandlerParams = {
  logger: (message: string) => void;
  retirementSignal?: AbortSignal;
  retiredError?: Error;
};

const BACKOFF_POLICY: BackoffPolicy = {
  initialMs: 1000,
  maxMs: 300_000,
  factor: 2,
  jitter: 0.1,
};

function is401Error(error: unknown): boolean {
  if (!error) {
    return false;
  }
  if (typeof error === "object" && "error_code" in error && typeof error.error_code === "number") {
    return error.error_code === 401;
  }
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  return normalizeLowercaseStringOrEmpty(message).includes("unauthorized");
}

export function createTelegramSendChatActionHandler({
  logger,
  retirementSignal,
  retiredError,
}: CreateTelegramSendChatActionHandlerParams) {
  let consecutive401Failures = 0;
  let consecutiveTransientFailures = 0;
  let transientCooldownUntilMs = 0;
  const blockedUntilByScope = new Map<string, Map<ChatAction, number>>();
  const isSuspended = () => consecutive401Failures >= 10;

  const resolveScopeKey = (chatId: number | string, threadId?: number) =>
    JSON.stringify([String(chatId), threadId ?? null]);

  const clearTransientCooldown = () => {
    consecutiveTransientFailures = 0;
    transientCooldownUntilMs = 0;
  };

  const assertNotCoolingDown = () => {
    const remainingMs = transientCooldownUntilMs - Date.now();
    if (remainingMs > 0) {
      throw new TelegramChatActionCooldownError(
        `sendChatAction transient cooldown active for ${Math.ceil(remainingMs)}ms`,
      );
    }
  };
  const assertCanSend = () => {
    if (isSuspended()) {
      throw new Error("sendChatAction suspended");
    }
    assertNotCoolingDown();
  };

  const sendChatAction = async (
    chatId: number | string,
    action: ChatAction,
    threadParams: TelegramSendChatActionParams | undefined,
    send: () => Promise<true>,
  ): Promise<void> => {
    if (isSuspended()) {
      return;
    }

    const attemptedAt = Date.now();
    assertNotCoolingDown();

    const threadId = threadParams?.message_thread_id;
    const scopeKey = resolveScopeKey(chatId, threadId);
    let blockedActions = blockedUntilByScope.get(scopeKey);
    const blockedUntil = blockedActions?.get(action);
    if (blockedUntil !== undefined && attemptedAt < blockedUntil) {
      return;
    }
    if (!blockedActions) {
      blockedActions = new Map();
      blockedUntilByScope.set(scopeKey, blockedActions);
    }
    blockedActions.set(action, Number.POSITIVE_INFINITY);

    try {
      await send();
    } finally {
      if (blockedUntilByScope.get(scopeKey) === blockedActions) {
        blockedActions.set(action, attemptedAt + TELEGRAM_CHAT_ACTION_INTERVAL_MS);
      }
    }
  };

  const sendWithBackoff = async <T>(
    send: () => Promise<T>,
    signal: AbortSignal,
    callerSignal: Parameters<Transformer>[3],
  ): Promise<T> => {
    signal.throwIfAborted();
    assertCanSend();
    try {
      if (consecutive401Failures > 0) {
        const backoffMs = computeBackoff(BACKOFF_POLICY, consecutive401Failures);
        logger(
          `sendChatAction backoff: waiting ${backoffMs}ms before retry ` +
            `(failure ${consecutive401Failures}/10)`,
        );
        await sleepWithAbort(backoffMs, signal);
      }
      assertCanSend();
      const result = await send();
      if (consecutive401Failures > 0) {
        logger(`sendChatAction recovered after ${consecutive401Failures} consecutive 401 failures`);
        consecutive401Failures = 0;
      }
      clearTransientCooldown();
      return result;
    } catch (error) {
      if (error instanceof TelegramChatActionCooldownError) {
        throw error;
      }
      if (retirementSignal?.aborted && error instanceof Error && error.name === "AbortError") {
        throw retiredError instanceof Error ? retiredError : error;
      }
      const cause = error instanceof HttpError ? error.error : error;
      if (callerSignal?.aborted && cause instanceof Error && cause.name === "AbortError") {
        throw error;
      }
      if (is401Error(error)) {
        clearTransientCooldown();
        consecutive401Failures++;

        if (consecutive401Failures >= 10) {
          logger(
            `CRITICAL: sendChatAction suspended after ${consecutive401Failures} consecutive 401 errors. ` +
              `Bot token is likely invalid. Telegram may DELETE the bot if requests continue. ` +
              `Replace the Telegram token in config/env, then restart the Gateway.`,
          );
        } else {
          logger(
            `sendChatAction 401 error (${consecutive401Failures}/10). ` +
              `Retrying with exponential backoff.`,
          );
        }
      } else if (isRetryableTelegramApiError(error)) {
        consecutiveTransientFailures++;
        const retryAfterMs = readTelegramRetryAfterMs(error);
        const cooldownMs =
          retryAfterMs !== undefined && retryAfterMs > 0
            ? retryAfterMs
            : computeBackoff(BACKOFF_POLICY, consecutiveTransientFailures);
        const cooldownStartedAt = Date.now();
        const coalescingUntilMs = cooldownStartedAt + TELEGRAM_CHAT_ACTION_INTERVAL_MS;
        transientCooldownUntilMs = Math.max(
          transientCooldownUntilMs,
          cooldownStartedAt + cooldownMs,
          coalescingUntilMs,
        );
        const effectiveCooldownMs = Math.max(0, transientCooldownUntilMs - cooldownStartedAt);
        logger(
          `sendChatAction transient error (${consecutiveTransientFailures}). ` +
            `Cooling down ${effectiveCooldownMs}ms before retry.`,
        );
      } else {
        clearTransientCooldown();
      }
      throw error;
    }
  };

  const apiTransformer: Transformer = async (prev, method, payload, signal) => {
    if (method !== "sendChatAction") {
      return prev(method, payload, signal);
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) {
      abort();
    } else {
      signal?.addEventListener("abort", abort, { once: true });
    }
    const onRetired = () => controller.abort();
    if (retirementSignal?.aborted) {
      onRetired();
    } else {
      retirementSignal?.addEventListener("abort", onRetired, { once: true });
    }
    try {
      return await sendWithBackoff(
        async () => {
          const result = await prev(method, payload, signal);
          if (!result.ok) {
            throw new GrammyError(`Call to '${method}' failed!`, result, method, payload);
          }
          return result;
        },
        controller.signal,
        signal,
      );
    } finally {
      signal?.removeEventListener("abort", abort);
      retirementSignal?.removeEventListener("abort", onRetired);
      controller.abort();
    }
  };

  const getNextAllowedDelayMs = (
    chatId: number | string,
    action: ChatAction,
    threadParams?: TelegramSendChatActionParams,
  ): number | undefined => {
    const now = Date.now();
    const cooldownRemainingMs = transientCooldownUntilMs - now;
    const scopeKey = resolveScopeKey(chatId, threadParams?.message_thread_id);
    const blockedUntil = blockedUntilByScope.get(scopeKey)?.get(action);
    const scopeRemainingMs =
      blockedUntil !== undefined && Number.isFinite(blockedUntil) ? blockedUntil - now : 0;
    const remainingMs = Math.max(cooldownRemainingMs, scopeRemainingMs);
    if (remainingMs <= 0) {
      return undefined;
    }
    return Math.min(TELEGRAM_CHAT_ACTION_INTERVAL_MS, Math.max(1, Math.ceil(remainingMs)));
  };

  return {
    apiTransformer,
    sendChatAction: async (...args: Parameters<typeof sendChatAction>): Promise<void> => {
      try {
        await sendChatAction(...args);
      } catch (error) {
        if (!(error instanceof TelegramChatActionCooldownError)) {
          throw error;
        }
      }
    },
    getNextAllowedDelayMs,
    noteMessageDelivered: (chatId: number | string, threadId?: number) => {
      blockedUntilByScope.delete(resolveScopeKey(chatId, threadId));
    },
    isSuspended,
    reset: () => {
      consecutive401Failures = 0;
      clearTransientCooldown();
      blockedUntilByScope.clear();
    },
  };
}
