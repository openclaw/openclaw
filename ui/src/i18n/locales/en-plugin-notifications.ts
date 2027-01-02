import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enPluginNotifications = {
  pluginNotifications: {
    mute: "Mute {plugin}",
    muted: "{plugin} is muted",
    unmute: "Unmute {plugin}",
    loading: "Loading plugin notifications…",
    refresh: "Refresh plugin notifications",
    error: "Couldn’t update plugin notifications. Refresh or try again.",
    emptyTitle: "Nothing from your plugins.",
    emptyBody: "Plugins can tell you here when they need you or have an update.",
  },
} satisfies TranslationMap;

export const registerPluginNotificationsEnglish = Object.assign(
  () => {
    Object.assign(en, enPluginNotifications);
  },
  { catalog: enPluginNotifications },
);
