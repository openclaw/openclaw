import { defineBundledChannelEntry } from "openclaw/plugin-sdk/channel-entry-contract";
import { registerTelegramMiniApp } from "./miniapp-api.js";
import { setTelegramBackgroundContext } from "./runtime-setter-api.js";
import { registerTelegramWidgetPresenter } from "./widget-api.js";

export default defineBundledChannelEntry({
  id: "telegram",
  name: "Telegram",
  description: "Telegram channel plugin",
  importMetaUrl: import.meta.url,
  plugin: {
    specifier: "./channel-plugin-api.js",
    exportName: "telegramPlugin",
  },
  secrets: {
    specifier: "./secret-contract-api.js",
    exportName: "channelSecrets",
  },
  runtime: {
    specifier: "./runtime-setter-api.js",
    exportName: "setTelegramRuntime",
  },
  accountInspect: {
    specifier: "./account-inspect-api.js",
    exportName: "inspectTelegramReadOnlyAccount",
  },
  registerCapabilities: (api) => {
    setTelegramBackgroundContext(api.lifecycle.runInBackgroundContext);
  },
  registerFull: (api) => {
    registerTelegramMiniApp(api);
    registerTelegramWidgetPresenter(api);
  },
});
