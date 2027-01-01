import {
  normalizeOptionalAccountId,
  resolveAccountKey,
} from "openclaw/plugin-sdk/account-resolution";
import { defineChannelSetupContract } from "openclaw/plugin-sdk/channel-setup";
import {
  DEFAULT_ACCOUNT_ID,
  patchTopLevelChannelConfigSection,
  setSetupChannelEnabled,
  type ChannelSetupAdapter,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/setup";
import { listFeishuAccountIds, resolveDefaultFeishuAccountId } from "./accounts.js";
import type { FeishuConfig } from "./types.js";

function readFeishuSection(cfg: OpenClawConfig) {
  // SAFETY: Feishu's registered schema types this entry in the open-ended channel map.
  return cfg.channels?.feishu as FeishuConfig | undefined;
}

export function resolveFeishuMutationTarget(cfg: OpenClawConfig, accountId: string) {
  const normalizedId = normalizeOptionalAccountId(accountId);
  if (!normalizedId) {
    throw new Error("Choose a valid Feishu account ID before changing an account.");
  }
  const section = readFeishuSection(cfg);
  const keys = Object.keys(section?.accounts ?? {});
  const matches = keys.filter((key) => normalizeOptionalAccountId(key) === normalizedId);
  const storedKey = matches[0];
  const isDefault = normalizedId === DEFAULT_ACCOUNT_ID;
  const hasDefault = isDefault && listFeishuAccountIds(cfg).includes(DEFAULT_ACCOUNT_ID);
  // A literal default takes precedence over punctuation aliases. Only combine
  // names when the account lookup actually resolves them to the same bot.
  if (
    matches.length > 1 ||
    (hasDefault && storedKey && !resolveAccountKey(section?.accounts, normalizedId))
  ) {
    throw new Error("Resolve duplicate Feishu account names before changing an account.");
  }
  if (isDefault && !storedKey && !hasDefault) {
    throw new Error("Choose an existing Feishu account or configure default credentials first.");
  }
  return { section, normalizedId, storedKey, accountCount: keys.length };
}

export function setFeishuNamedAccountEnabled(
  cfg: OpenClawConfig,
  accountId: string,
  enabled: boolean,
): OpenClawConfig {
  const feishuCfg = readFeishuSection(cfg);
  return patchTopLevelChannelConfigSection({
    cfg,
    channel: "feishu",
    patch: {
      accounts: {
        ...feishuCfg?.accounts,
        [accountId]: {
          ...feishuCfg?.accounts?.[accountId],
          enabled,
        },
      },
    },
  });
}

export function setFeishuAccountEnabled(cfg: OpenClawConfig, accountId: string, enabled: boolean) {
  const { section, storedKey, normalizedId, accountCount } = resolveFeishuMutationTarget(
    cfg,
    accountId,
  );
  // An empty map still has a single channel switch. With siblings, even an
  // inherited default needs its own flag so a toggle cannot affect other bots.
  if (normalizedId === DEFAULT_ACCOUNT_ID && accountCount === 0) {
    return setSetupChannelEnabled(cfg, "feishu", enabled);
  }
  // Earlier versions disabled the channel for a sole stored default. Restore
  // that switch only when re-enabling it cannot turn on a sibling.
  const restoreChannel =
    enabled &&
    section?.enabled === false &&
    normalizedId === DEFAULT_ACCOUNT_ID &&
    storedKey &&
    accountCount === 1;
  return setFeishuNamedAccountEnabled(
    restoreChannel ? setSetupChannelEnabled(cfg, "feishu", true) : cfg,
    storedKey ?? normalizedId,
    enabled,
  );
}

export const feishuSetupAdapter: ChannelSetupAdapter = {
  resolveAccountId: ({ cfg, accountId }) => {
    const id = accountId?.trim() || resolveDefaultFeishuAccountId(cfg);
    // The setup pipeline promotes shared settings for non-default targets
    // before applyAccountConfig. Classify default aliases before that move.
    return normalizeOptionalAccountId(id) === DEFAULT_ACCOUNT_ID ? DEFAULT_ACCOUNT_ID : id;
  },
  applyAccountConfig: ({ cfg, accountId }) =>
    setFeishuAccountEnabled(cfg, accountId || DEFAULT_ACCOUNT_ID, true),
};

export const feishuSetupContract = defineChannelSetupContract({
  fields: {},
  legacyAdapter: feishuSetupAdapter,
});
