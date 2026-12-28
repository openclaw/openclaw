import {
  createAccountListHelpers,
  hasConfiguredAccountValue,
  mergeAccountConfig,
  normalizeAccountId,
  resolveNormalizedAccountEntry,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/account-core";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import type { TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

export function resolveTelegramAccountConfig(
  cfg: OpenClawConfig,
  accountId: string,
): TelegramAccountConfig | undefined {
  const normalized = normalizeAccountId(accountId);
  return resolveNormalizedAccountEntry(
    cfg.channels?.telegram?.accounts,
    normalized,
    normalizeAccountId,
  );
}

export function mergeTelegramAccountConfig(
  cfg: OpenClawConfig,
  accountId: string,
): TelegramAccountConfig {
  const channelConfig = cfg.channels?.telegram;
  const isMultiAccount = Object.keys(channelConfig?.accounts ?? {}).length > 1;
  return mergeAccountConfig<TelegramAccountConfig>({
    channelConfig,
    accountConfig: resolveTelegramAccountConfig(cfg, accountId),
    omitKeys: ["defaultAccount"],
    inheritEmptyKeys: { capabilities: "array", ...(isMultiAccount ? {} : { groups: "object" }) },
    preserveRootAllowFrom: true,
  });
}

/** `accountConfig` is the merged account config, so the order is account, channel, messages. */
export function resolveTelegramAckReactionScope(
  cfg: OpenClawConfig,
  accountConfig: TelegramAccountConfig,
) {
  return accountConfig.ackReactionScope ?? cfg.messages?.ackReactionScope ?? "group-mentions";
}

export function resolveTelegramLegacyWebhookListener(
  configured: TelegramAccountConfig["legacyWebhook"],
): { port: number; host: string } | undefined {
  if (!configured) {
    return undefined;
  }
  return { port: configured.port, host: configured.host ?? "127.0.0.1" };
}

function resolveTelegramBindingAccountId(
  binding: NonNullable<OpenClawConfig["bindings"]>[number],
): string | null {
  const match = binding?.match;
  if (normalizeLowercaseStringOrEmpty(match?.channel) !== "telegram") {
    return null;
  }
  const accountId = typeof match?.accountId === "string" ? match.accountId : "";
  if (!accountId.trim() || accountId.trim() === "*") {
    return null;
  }
  return normalizeAccountId(accountId);
}

export function hasTelegramAccountConfig(cfg: OpenClawConfig, accountId: string): boolean {
  const normalized = normalizeAccountId(accountId);
  if (resolveTelegramAccountConfig(cfg, normalized)) {
    return true;
  }
  const channel = cfg.channels?.telegram;
  if (
    normalized !== DEFAULT_ACCOUNT_ID &&
    (Object.keys(channel?.accounts ?? {}).length > 0 ||
      !cfg.bindings?.some((binding) => resolveTelegramBindingAccountId(binding) === normalized))
  ) {
    return false;
  }
  return (
    hasConfiguredAccountValue(channel?.botToken) ||
    hasConfiguredAccountValue(channel?.tokenFile) ||
    (normalized === DEFAULT_ACCOUNT_ID && hasConfiguredAccountValue(process.env.TELEGRAM_BOT_TOKEN))
  );
}

const { listAccountIds: listTelegramAccountIds } = createAccountListHelpers("telegram", {
  normalizeAccountId,
  additionalAccountIds: (cfg) =>
    [
      ...new Set(
        (cfg.bindings ?? []).map(resolveTelegramBindingAccountId).filter((id) => id !== null),
      ),
    ].toSorted((left, right) => left.localeCompare(right)),
  hasImplicitDefaultAccount: (cfg) => hasTelegramAccountConfig(cfg, DEFAULT_ACCOUNT_ID),
});

export { listTelegramAccountIds };
