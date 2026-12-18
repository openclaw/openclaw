import type {
  ChannelDoctorConfigMutation,
  ChannelDoctorLegacyConfigRule,
} from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  defineChannelAliasMigration,
  normalizeChannelConfigEntries,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

function isEnabledCatchup(value: unknown): boolean {
  return isRecord(value) && value.enabled === true;
}

function imessageEntryHasRetiredCatchup(entry: unknown): boolean {
  if (!isRecord(entry)) {
    return false;
  }
  if (Object.hasOwn(entry, "catchup") && !isEnabledCatchup(entry.catchup)) {
    return true;
  }
  const accounts = entry.accounts;
  if (!isRecord(accounts)) {
    return false;
  }
  return Object.values(accounts).some(
    (account) =>
      isRecord(account) && Object.hasOwn(account, "catchup") && !isEnabledCatchup(account.catchup),
  );
}

const streamingAliasMigration = defineChannelAliasMigration({
  channelId: "imessage",
  streaming: { defaultMode: "partial", deliveryOnly: true },
});

export const legacyConfigRules: ChannelDoctorLegacyConfigRule[] = [
  {
    path: ["channels", "imessage"],
    message:
      "disabled channels.imessage.catchup config is retired; iMessage now recovers via always-on inbound dedupe and a stale-backlog age fence. " +
      'Run "openclaw doctor --fix" to remove disabled catchup blocks.',
    match: (value) => imessageEntryHasRetiredCatchup(value),
  },
  ...streamingAliasMigration.legacyConfigRules,
];

export function normalizeCompatibilityConfig({
  cfg,
}: {
  cfg: OpenClawConfig;
}): ChannelDoctorConfigMutation {
  const catchup = normalizeChannelConfigEntries({
    cfg,
    channelId: "imessage",
    normalizeEntry: ({ entry, accountId, changes }) => {
      if (!Object.hasOwn(entry, "catchup") || isEnabledCatchup(entry.catchup)) {
        return { entry, changed: false };
      }
      const next = { ...entry };
      delete next.catchup;
      changes.push(
        `Removed disabled ${accountId === undefined ? "channels.imessage" : "channels.imessage.accounts.*"}.catchup. Catch-up delivery is no longer supported, so old messages are not replayed.`,
      );
      return { entry: next, changed: true };
    },
  });
  return streamingAliasMigration.normalizeChannelConfig({
    cfg: catchup.config,
    changes: catchup.changes,
  });
}
