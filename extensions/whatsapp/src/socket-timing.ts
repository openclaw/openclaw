import type {
  AnyMessageContent,
  MiscMessageGenerationOptions,
  WAMessage,
  WAPresence,
} from "baileys";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import {
  parseStrictPositiveInteger,
  resolveTimerTimeoutMs,
} from "openclaw/plugin-sdk/number-runtime";
import { raceWithTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { markWhatsAppNativeReplyAbsent } from "./inbound/send-result.js";
import { resolveQuotedMessageOptionsForSend } from "./quoted-message.js";

export type WhatsAppSocketTimingOptions = {
  keepAliveIntervalMs?: number;
  connectTimeoutMs?: number;
  defaultQueryTimeoutMs?: number;
};

export type WhatsAppSocketOperationAdapter = {
  sendMessage: (
    jid: string,
    content: AnyMessageContent,
    options?: MiscMessageGenerationOptions,
  ) => Promise<WAMessage | undefined>;
  sendPresenceUpdate: (presence: WAPresence, jid?: string) => Promise<unknown>;
};

type WhatsAppSocketOperationTimeoutHooks = {
  assertCurrent?: () => void;
  onSendMessageTimeout?: (params: { jid: string; promise: Promise<WAMessage | undefined> }) => void;
};

const socketSendMessageQueues = new WeakMap<WhatsAppSocketOperationAdapter, Promise<void>>();

export const DEFAULT_WHATSAPP_SOCKET_TIMING: Required<WhatsAppSocketTimingOptions> = {
  keepAliveIntervalMs: 25_000,
  connectTimeoutMs: 60_000,
  defaultQueryTimeoutMs: 60_000,
};

class WhatsAppSocketOperationTimeoutError extends Error {
  readonly deliveryState = "unknown";

  constructor(
    readonly operation: string,
    readonly timeoutMs: number,
  ) {
    super(`WhatsApp socket ${operation} timed out after ${timeoutMs}ms; delivery state is unknown`);
    this.name = "WhatsAppSocketOperationTimeoutError";
  }
}

export function resolveWhatsAppSocketTiming(
  overrides?: WhatsAppSocketTimingOptions,
  cfg?: OpenClawConfig,
): Required<WhatsAppSocketTimingOptions> {
  return {
    keepAliveIntervalMs:
      parseStrictPositiveInteger(overrides?.keepAliveIntervalMs) ??
      DEFAULT_WHATSAPP_SOCKET_TIMING.keepAliveIntervalMs,
    connectTimeoutMs:
      parseStrictPositiveInteger(overrides?.connectTimeoutMs) ??
      resolveTimeoutMs(
        "plugin.whatsapp.socket.connect",
        DEFAULT_WHATSAPP_SOCKET_TIMING.connectTimeoutMs,
        cfg,
      ),
    defaultQueryTimeoutMs:
      parseStrictPositiveInteger(overrides?.defaultQueryTimeoutMs) ??
      resolveTimeoutMs(
        "plugin.whatsapp.socket.query",
        DEFAULT_WHATSAPP_SOCKET_TIMING.defaultQueryTimeoutMs,
        cfg,
      ),
  };
}

export function isWhatsAppSocketOperationTimeoutError(
  error: unknown,
): error is WhatsAppSocketOperationTimeoutError {
  return error instanceof WhatsAppSocketOperationTimeoutError;
}

export function resolveWhatsAppSocketOperationTimeoutMs(timeoutMs: number): number {
  return resolveTimerTimeoutMs(
    timeoutMs,
    resolveTimeoutMs(
      "plugin.whatsapp.socket.query",
      DEFAULT_WHATSAPP_SOCKET_TIMING.defaultQueryTimeoutMs,
    ),
  );
}

export async function withWhatsAppSocketOperationTimeout<T>(
  operation: string,
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  const resolvedTimeoutMs = resolveWhatsAppSocketOperationTimeoutMs(timeoutMs);
  return await raceWithTimeout(
    promise,
    resolvedTimeoutMs,
    () => {
      onTimeout?.();
      throw new WhatsAppSocketOperationTimeoutError(operation, resolvedTimeoutMs);
    },
    { ref: false },
  );
}

export function createWhatsAppSocketOperationTimeoutAdapter(
  sock: WhatsAppSocketOperationAdapter,
  timeoutMs: number,
  hooks?: WhatsAppSocketOperationTimeoutHooks,
): WhatsAppSocketOperationAdapter {
  const operationTimeoutMs = resolveWhatsAppSocketOperationTimeoutMs(timeoutMs);
  const runOperation = <T>(
    operation: keyof WhatsAppSocketOperationAdapter,
    send: () => Promise<T>,
    onTimeout?: (promise: Promise<T>) => void,
  ) => {
    const effect = captureEffectAuthority();
    const run = () => {
      let active = true;
      const promise = effect.initiate(() => {
        if (!active) {
          throw new WhatsAppSocketOperationTimeoutError(operation, operationTimeoutMs);
        }
        hooks?.assertCurrent?.();
        return send();
      });
      return withWhatsAppSocketOperationTimeout(operation, promise, operationTimeoutMs, () => {
        active = false;
        onTimeout?.(promise);
      });
    };
    return operation === "sendMessage"
      ? enqueueKeyedTask({ tails: socketSendMessageQueues, key: sock, task: run })
      : run();
  };
  return {
    sendMessage: (jid, content, options) =>
      runOperation(
        "sendMessage",
        () => {
          const resolvedOptions = resolveQuotedMessageOptionsForSend(options);
          const nativeReplyAbsent = !resolvedOptions?.quoted;
          const result = resolvedOptions
            ? sock.sendMessage(jid, content, resolvedOptions)
            : sock.sendMessage(jid, content);
          return nativeReplyAbsent ? result.then(markWhatsAppNativeReplyAbsent) : result;
        },
        (promise) => hooks?.onSendMessageTimeout?.({ jid, promise }),
      ),
    sendPresenceUpdate: (presence, jid) =>
      runOperation("sendPresenceUpdate", () =>
        jid === undefined
          ? sock.sendPresenceUpdate(presence)
          : sock.sendPresenceUpdate(presence, jid),
      ),
  };
}
