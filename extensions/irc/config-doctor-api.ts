import type {
  ChannelDoctorConfigMutation,
  ChannelDoctorLegacyConfigRule,
} from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  asObjectRecord,
  defineChannelAliasMigration,
  stripRetiredChannelKeys,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";

const streamingAliasMigration = defineChannelAliasMigration({
  channelId: "irc",
  streaming: { defaultMode: "partial", deliveryOnly: true },
  accountStreamingReplacesRoot: true,
});

const RETIRED_IRC_KEYS = new Set(["mentionPatterns"]);

export const legacyConfigRules: ChannelDoctorLegacyConfigRule[] = [
  ...streamingAliasMigration.legacyConfigRules,
  {
    path: ["channels", "irc"],
    match: (value) => Object.hasOwn(asObjectRecord(value) ?? {}, "mentionPatterns"),
    message:
      'channels.irc.mentionPatterns was accepted but never read; configure mention patterns with messages.groupChat.mentionPatterns. Run "openclaw doctor --fix".',
  },
  {
    path: ["channels", "irc", "accounts"],
    match: (value) =>
      Object.values(asObjectRecord(value) ?? {}).some((account) =>
        Object.hasOwn(asObjectRecord(account) ?? {}, "mentionPatterns"),
      ),
    message:
      'channels.irc.accounts.<id>.mentionPatterns was accepted but never read; configure mention patterns with messages.groupChat.mentionPatterns. Run "openclaw doctor --fix".',
  },
];

export function normalizeCompatibilityConfig({
  cfg,
}: {
  cfg: OpenClawConfig;
}): ChannelDoctorConfigMutation {
  const aliases = streamingAliasMigration.normalizeChannelConfig({ cfg });
  const changes = [...aliases.changes];
  const stripped = stripRetiredChannelKeys({
    cfg: aliases.config,
    channelId: "irc",
    keys: RETIRED_IRC_KEYS,
    scope: "root-and-accounts",
    onRemove: (removed) => {
      changes.push(`Removed ${removed.pathPrefix}.${removed.key}; it was never read.`);
    },
  });
  return { config: stripped.config, changes };
}
