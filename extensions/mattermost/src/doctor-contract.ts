import { defineChannelAliasMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";

export const { legacyConfigRules, normalizeChannelConfig: normalizeCompatibilityConfig } =
  defineChannelAliasMigration({
    channelId: "mattermost",
    streaming: { defaultMode: "partial" },
    accountStreamingReplacesRoot: true,
  });
