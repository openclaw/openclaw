import { AsyncLocalStorage } from "node:async_hooks";
import type { Transformer } from "grammy";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  finiteSecondsToTimerSafeMilliseconds,
  MAX_TIMER_TIMEOUT_MS,
  MAX_TIMER_TIMEOUT_SECONDS,
} from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs, resolveTimeoutSeconds } from "openclaw/plugin-sdk/time-runtime";

export type TelegramTimeoutConfig = Pick<OpenClawConfig, "timeouts">;

export const TELEGRAM_GET_UPDATES_REQUEST_TIMEOUT_MS = 45_000;
const TELEGRAM_DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const TELEGRAM_DEFAULT_LONG_POLL_TIMEOUT_SECONDS = 30;
const TELEGRAM_LONG_POLL_ABORT_MARGIN_SECONDS = 5;
const TELEGRAM_UPLOAD_ASSUMED_BYTES_PER_SECOND = 2 * 1024 * 1024;
const TELEGRAM_UPLOAD_RESPONSE_MARGIN_MS = 15_000;
const TELEGRAM_UPLOAD_MAX_TIMEOUT_MS = 30 * 60_000;
export const TELEGRAM_CLIENT_TIMEOUT_BACKSTOP_SECONDS = TELEGRAM_UPLOAD_MAX_TIMEOUT_MS / 1000 + 60;

const TELEGRAM_REQUEST_TIMEOUTS_MS = {
  deletemycommands: 15_000,
  deletewebhook: 15_000,
  deletemessage: 15_000,
  editforumtopic: 15_000,
  editmessagetext: 15_000,
  getchat: 15_000,
  getfile: 30_000,
  getme: 15_000,
  getupdates: TELEGRAM_GET_UPDATES_REQUEST_TIMEOUT_MS,
  pinchatmessage: 15_000,
  sendanimation: 30_000,
  sendaudio: 30_000,
  sendchataction: TELEGRAM_DEFAULT_REQUEST_TIMEOUT_MS,
  senddocument: 30_000,
  sendmessage: TELEGRAM_DEFAULT_REQUEST_TIMEOUT_MS,
  sendmessagedraft: TELEGRAM_DEFAULT_REQUEST_TIMEOUT_MS,
  sendphoto: 30_000,
  sendvideo: 30_000,
  sendvoice: 30_000,
  setmessagereaction: 10_000,
  setmycommands: 15_000,
  setwebhook: 15_000,
} as const;

function resolveConfiguredTimeoutMs(timeoutSeconds: unknown, minimumMs: number): number {
  if (typeof timeoutSeconds !== "number" || !Number.isFinite(timeoutSeconds)) {
    return Math.max(minimumMs, 0);
  }
  return Math.max(
    minimumMs,
    finiteSecondsToTimerSafeMilliseconds(Math.max(1, timeoutSeconds), {
      floorSeconds: true,
    }) ?? MAX_TIMER_TIMEOUT_MS,
  );
}

function resolveTelegramUploadTimeoutMs(uploadBytes: number | undefined): number {
  if (typeof uploadBytes !== "number" || !Number.isFinite(uploadBytes) || uploadBytes <= 0) {
    return 0;
  }
  const transferMs = Math.ceil(uploadBytes / TELEGRAM_UPLOAD_ASSUMED_BYTES_PER_SECOND) * 1000;
  return Math.min(transferMs + TELEGRAM_UPLOAD_RESPONSE_MARGIN_MS, TELEGRAM_UPLOAD_MAX_TIMEOUT_MS);
}

export function resolveTelegramRequestTimeoutMs(
  method: string | null,
  timeoutSeconds?: unknown,
  uploadBytes?: number,
  cfg?: TelegramTimeoutConfig,
): number | undefined {
  if (!method) {
    return undefined;
  }
  if (method === "getupdates") {
    return resolveTimeoutMs(
      "plugin.telegram.get-updates-request",
      TELEGRAM_REQUEST_TIMEOUTS_MS.getupdates,
      cfg,
    );
  }
  const baseTimeoutMs =
    TELEGRAM_REQUEST_TIMEOUTS_MS[method as keyof typeof TELEGRAM_REQUEST_TIMEOUTS_MS] ??
    TELEGRAM_DEFAULT_REQUEST_TIMEOUT_MS;
  const methodTimeoutMs =
    typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds)
      ? resolveConfiguredTimeoutMs(timeoutSeconds, baseTimeoutMs)
      : resolveTimeoutMs("plugin.telegram.api-request", baseTimeoutMs, cfg);
  return Math.max(methodTimeoutMs, resolveTelegramUploadTimeoutMs(uploadBytes));
}

export function resolveTelegramClientBackstopSeconds(cfg?: TelegramTimeoutConfig): number {
  const longestRequestMs = Math.max(
    resolveTimeoutMs("plugin.telegram.api-request", 0, cfg),
    resolveTimeoutMs("plugin.telegram.get-updates-request", 0, cfg),
  );
  return resolveTimeoutSeconds(
    "plugin.telegram.client-backstop",
    Math.min(
      MAX_TIMER_TIMEOUT_SECONDS,
      Math.max(TELEGRAM_CLIENT_TIMEOUT_BACKSTOP_SECONDS, Math.ceil(longestRequestMs / 1000) + 60),
    ),
    cfg,
  );
}

const telegramUploadBytesByFile = new WeakMap<object, number>();
const telegramUploadBytesStore = new AsyncLocalStorage<number>();

export function recordTelegramUploadBytes<T extends object>(file: T, uploadBytes: number): T {
  telegramUploadBytesByFile.set(file, uploadBytes);
  return file;
}

function readRecordedUploadBytes(value: unknown): number {
  return (typeof value === "object" && value !== null && telegramUploadBytesByFile.get(value)) || 0;
}

function readTelegramPayloadUploadBytes(payload: unknown): number {
  let uploadBytes = 0;
  for (const value of Object.values(payload ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "object" && item !== null && "media" in item) {
          uploadBytes += readRecordedUploadBytes(item.media);
        }
      }
    } else {
      uploadBytes += readRecordedUploadBytes(value);
    }
  }
  return uploadBytes;
}

export const telegramUploadTimeoutTransformer: Transformer = (prev, method, payload, signal) => {
  const uploadBytes = readTelegramPayloadUploadBytes(payload);
  return uploadBytes > 0
    ? telegramUploadBytesStore.run(uploadBytes, () => prev(method, payload, signal))
    : prev(method, payload, signal);
};

export function getTelegramUploadBytes(): number | undefined {
  return telegramUploadBytesStore.getStore();
}

export function resolveTelegramLongPollTimeoutSeconds(
  timeoutSeconds: unknown,
  cfg?: TelegramTimeoutConfig,
  requestTimeoutMs = resolveTimeoutMs(
    "plugin.telegram.get-updates-request",
    TELEGRAM_GET_UPDATES_REQUEST_TIMEOUT_MS,
    cfg,
  ),
): number {
  const maxLongPollTimeoutSeconds = Math.max(
    0,
    Math.floor(requestTimeoutMs / 1000) - TELEGRAM_LONG_POLL_ABORT_MARGIN_SECONDS,
  );
  const configuredTimeoutSeconds =
    typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds)
      ? Math.max(1, Math.floor(timeoutSeconds))
      : resolveTimeoutSeconds(
          "plugin.telegram.long-poll",
          TELEGRAM_DEFAULT_LONG_POLL_TIMEOUT_SECONDS,
          cfg,
        );
  return Math.min(configuredTimeoutSeconds, maxLongPollTimeoutSeconds);
}

export function resolveTelegramStartupProbeTimeoutMs(
  timeoutSeconds: unknown,
  cfg?: TelegramTimeoutConfig,
): number {
  return typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds)
    ? resolveConfiguredTimeoutMs(timeoutSeconds, TELEGRAM_REQUEST_TIMEOUTS_MS.getme)
    : resolveTimeoutMs("plugin.telegram.startup-probe", TELEGRAM_REQUEST_TIMEOUTS_MS.getme, cfg);
}
