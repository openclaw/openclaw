import { runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { TelegramRuntime } from "./runtime.types.js";

const {
  setRuntime: setTelegramRuntime,
  getRuntime: getTelegramRuntime,
  tryGetRuntime: getOptionalTelegramRuntime,
} = createPluginRuntimeStore<TelegramRuntime>({
  pluginId: "telegram",
  errorMessage: "Telegram runtime not initialized",
});
type BackgroundRunner = <T>(run: () => T) => T;
const telegramBackgroundContext = createPluginRuntimeStore<BackgroundRunner>({
  key: "openclaw.telegramBackgroundContext",
  errorMessage: "Telegram background context not initialized",
});

export function setTelegramBackgroundContext(run: BackgroundRunner | undefined): void {
  if (run) {
    telegramBackgroundContext.setRuntime(run);
  }
}

export function getTelegramBackgroundContext(): BackgroundRunner {
  return telegramBackgroundContext.tryGetRuntime() ?? runInDetachedAsyncContext;
}
export { getOptionalTelegramRuntime, getTelegramRuntime, setTelegramRuntime };
