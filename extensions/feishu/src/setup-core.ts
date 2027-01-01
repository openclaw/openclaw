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
  if (normalizedId === DEFAULT_ACCOUNT_ID && accountCount === 0) {
    return setSetupChannelEnabled(cfg, "feishu", enabled);
  }
  const restoreSoleDefault =
    enabled &&
    section?.enabled === false &&
    normalizedId === DEFAULT_ACCOUNT_ID &&
    storedKey &&
    accountCount === 1;
  return setFeishuNamedAccountEnabled(
    restoreSoleDefault ? setSetupChannelEnabled(cfg, "feishu", true) : cfg,
    storedKey ?? normalizedId,
    enabled,
  );
}

export const feishuSetupAdapter: ChannelSetupAdapter = {
  resolveAccountId: ({ cfg, accountId }) => {
    const id = accountId?.trim() || resolveDefaultFeishuAccountId(cfg);
    return normalizeOptionalAccountId(id) === DEFAULT_ACCOUNT_ID ? DEFAULT_ACCOUNT_ID : id;
  },
  applyAccountConfig: ({ cfg, accountId }) => {
    const next = setFeishuAccountEnabled(cfg, accountId || DEFAULT_ACCOUNT_ID, true);
    if (readFeishuSection(next)?.enabled === false) {
      throw new Error(
        "Feishu is disabled. Check which bots should run, then set channels.feishu.enabled to true before adding this account.",
      );
    }
    return next;
  },
};

export const feishuSetupContract = defineChannelSetupContract({
  fields: {},
  legacyAdapter: feishuSetupAdapter,
});
