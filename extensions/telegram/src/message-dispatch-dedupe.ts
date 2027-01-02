import type { Message } from "grammy/types";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  createChannelReplayGuard,
  runClaimableDedupeClaimLoop,
  type ChannelReplayClaimHandle,
} from "openclaw/plugin-sdk/persistent-dedupe";

const TELEGRAM_MESSAGE_DISPATCH_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TELEGRAM_MESSAGE_DISPATCH_DEDUPE_NAMESPACE = "global";
const TELEGRAM_MESSAGE_DISPATCH_DEDUPE_NAMESPACE_PREFIX = "telegram.message-dispatch-dedupe";
const TELEGRAM_MESSAGE_DISPATCH_DEDUPE_STATE_PLUGIN_ID = "telegram-message-dispatch-dedupe";
const TELEGRAM_MESSAGE_DISPATCH_DEDUPE_MEMORY_MAX_ENTRIES = 50_000;
const TELEGRAM_MESSAGE_DISPATCH_DEDUPE_STATE_MAX_ENTRIES = 50_000;

type TelegramMessageDispatchReplayForgetFailure = {
  key: string;
  error?: unknown;
};

export class TelegramMessageDispatchReplayForgetError extends Error {
  readonly failures: TelegramMessageDispatchReplayForgetFailure[];
  override readonly cause: unknown;

  constructor(failures: readonly TelegramMessageDispatchReplayForgetFailure[]) {
    const count = failures.length;
    super(`telegram message dispatch dedupe rollback failed for ${count} key(s)`, {
      cause: failures.find((failure) => failure.error !== undefined)?.error,
    });
    this.name = "TelegramMessageDispatchReplayForgetError";
    this.failures = [...failures];
    this.cause = failures.find((failure) => failure.error !== undefined)?.error;
  }
}

function buildTelegramMessageDispatchStoredReplayKey(params: {
  accountId: string;
  botUserId: number;
  msg: Message;
  callbackQueryId?: string;
}): string | null {
  if (params.callbackQueryId) {
    return JSON.stringify([
      "account",
      params.accountId,
      "bot",
      String(params.botUserId),
      "callback",
      params.callbackQueryId,
    ]);
  }
  const chatId = params.msg.chat?.id;
  const messageId = params.msg.message_id;
  if (chatId == null || typeof messageId !== "number" || messageId <= 0) {
    return null;
  }
  return JSON.stringify([
    "account",
    params.accountId,
    "bot",
    String(params.botUserId),
    "message",
    String(chatId),
    messageId,
  ]);
}

type TelegramMessageDispatchReplayEvent =
  | Parameters<typeof buildTelegramMessageDispatchStoredReplayKey>[0]
  | { keys?: readonly string[] };

export function createTelegramMessageDispatchReplayGuard(
  params: {
    onDiskError?: (error: unknown) => void;
  } = {},
) {
  return createChannelReplayGuard<TelegramMessageDispatchReplayEvent>({
    dedupe: {
      ttlMs: TELEGRAM_MESSAGE_DISPATCH_DEDUPE_TTL_MS,
      memoryMaxSize: TELEGRAM_MESSAGE_DISPATCH_DEDUPE_MEMORY_MAX_ENTRIES,
      pluginId: TELEGRAM_MESSAGE_DISPATCH_DEDUPE_STATE_PLUGIN_ID,
      namespacePrefix: TELEGRAM_MESSAGE_DISPATCH_DEDUPE_NAMESPACE_PREFIX,
      stateMaxEntries: TELEGRAM_MESSAGE_DISPATCH_DEDUPE_STATE_MAX_ENTRIES,
      ...(params.onDiskError ? { onDiskError: params.onDiskError } : {}),
    },
    buildReplayKey: (event) =>
      "msg" in event ? buildTelegramMessageDispatchStoredReplayKey(event) : (event.keys ?? []),
    namespace: () => TELEGRAM_MESSAGE_DISPATCH_DEDUPE_NAMESPACE,
  });
}

type TelegramMessageDispatchReplayGuard = Pick<
  ReturnType<typeof createTelegramMessageDispatchReplayGuard>,
  "claim" | "forget" | "warmup"
>;

export async function claimTelegramMessageDispatchReplay(
  params: {
    guard: TelegramMessageDispatchReplayGuard;
  } & Parameters<typeof buildTelegramMessageDispatchStoredReplayKey>[0],
) {
  const { guard, ...event } = params;
  return await runClaimableDedupeClaimLoop(
    () => guard.claim(event),
    (_error, rejectionCount) => rejectionCount <= 1,
  );
}

export async function commitTelegramMessageDispatchReplay(params: {
  guard: TelegramMessageDispatchReplayGuard;
  claims?: readonly ChannelReplayClaimHandle[];
  requirePersistent?: boolean;
}): Promise<void> {
  const claims = [...new Set(params.claims ?? [])];
  const committedKeys: string[] = [];
  for (const [index, claim] of claims.entries()) {
    let diskError: unknown;
    try {
      const recorded = await claim.commit(
        params.requirePersistent === true
          ? {
              onDiskError: (error) => {
                diskError = error;
              },
            }
          : undefined,
      );
      if (params.requirePersistent === true && diskError !== undefined) {
        throw diskError instanceof Error
          ? diskError
          : new Error(formatErrorMessage(diskError), { cause: diskError });
      }
      if (recorded) {
        committedKeys.push(...claim.keys);
      }
    } catch (error) {
      for (const pendingClaim of claims.slice(index + 1)) {
        pendingClaim.release({ error });
      }

      const failures: TelegramMessageDispatchReplayForgetFailure[] = [];
      for (const committedKey of committedKeys) {
        try {
          const forgotten = await params.guard.forget({ keys: [committedKey] });
          if (!forgotten) {
            failures.push({ key: committedKey });
          }
        } catch (rollbackError) {
          failures.push({ key: committedKey, error: rollbackError });
        }
      }

      let failedKeyCleanupError: unknown;
      try {
        await params.guard.forget(
          { keys: claim.keys },
          {
            onDiskError: (rollbackError) => {
              failedKeyCleanupError = rollbackError;
            },
          },
        );
      } catch (rollbackError) {
        failedKeyCleanupError = rollbackError;
      }
      if (failedKeyCleanupError !== undefined) {
        failures.push(...claim.keys.map((key) => ({ key, error: failedKeyCleanupError })));
      }
      if (failures.length > 0) {
        throw new TelegramMessageDispatchReplayForgetError(failures);
      }
      throw error;
    }
  }
}

export function releaseTelegramMessageDispatchReplay(params: {
  claims?: readonly ChannelReplayClaimHandle[];
  error?: unknown;
}): void {
  for (const claim of new Set(params.claims ?? [])) {
    claim.release({ error: params.error });
  }
}
