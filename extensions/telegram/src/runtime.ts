import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-entry-contract";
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
const telegramBackgroundContext = createPluginRuntimeStore<
  NonNullable<OpenClawPluginApi["lifecycle"]["runInBackgroundContext"]>
>({
  key: "openclaw.telegramBackgroundContext",
  errorMessage: "Telegram background context not initialized",
});

export function setTelegramBackgroundContext(
  run: OpenClawPluginApi["lifecycle"]["runInBackgroundContext"],
): void {
  if (!run) {
    throw new Error("Telegram requires a managed plugin background context");
  }
  telegramBackgroundContext.setRuntime(run);
}

export const getTelegramBackgroundContext = telegramBackgroundContext.getRuntime;
export { getOptionalTelegramRuntime, getTelegramRuntime, setTelegramRuntime };
