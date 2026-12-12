// Telegram test support owns cleanup for process-global plugin state.
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { TelegramRuntime } from "./runtime.types.js";

const TELEGRAM_ACCOUNT_THROTTLERS_KEY = Symbol.for("openclaw.telegram.accountThrottlers");
const TELEGRAM_POLLING_LEASES_KEY = Symbol.for("openclaw.telegram.pollingLeases");
const TELEGRAM_SENT_MESSAGES_STATE_KEY = Symbol.for("openclaw.telegramSentMessagesState");

const { clearRuntime } = createPluginRuntimeStore<TelegramRuntime>({
  pluginId: "telegram",
  errorMessage: "Telegram runtime not initialized",
});

const { clearRuntime: clearTopicNameCache } = createPluginRuntimeStore<unknown>({
  key: "openclaw.telegramTopicNameCacheState",
  errorMessage: "Telegram topic-name cache not initialized",
});

const { clearRuntime: clearMessageCache } = createPluginRuntimeStore<unknown>({
  key: "openclaw.telegram.messageCacheBuckets",
  errorMessage: "Telegram message cache not initialized",
});

function clearMapState(key: symbol): void {
  const globalRecord = globalThis as Record<PropertyKey, unknown>;
  const value = globalRecord[key];
  if (value instanceof Map) {
    value.clear();
  }
}

export function clearTelegramRuntimeForTest(): void {
  clearRuntime();
}

export function resetTelegramAccountThrottlersForTest(): void {
  clearMapState(TELEGRAM_ACCOUNT_THROTTLERS_KEY);
}

export function resetTelegramMessageCacheForTest(): void {
  clearMessageCache();
}

export function resetTelegramPollingLeasesForTest(): void {
  const proc = process as NodeJS.Process & {
    [TELEGRAM_POLLING_LEASES_KEY]?: Map<unknown, unknown>;
  };
  proc[TELEGRAM_POLLING_LEASES_KEY]?.clear();
}

export function resetTelegramSentMessageCacheForTest(): void {
  const globalRecord = globalThis as Record<PropertyKey, unknown>;
  delete globalRecord[TELEGRAM_SENT_MESSAGES_STATE_KEY];
}

export function resetTelegramTopicNameCacheForTest(): void {
  clearTopicNameCache();
}
