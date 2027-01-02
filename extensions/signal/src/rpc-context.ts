import type { OpenClawConfig } from "openclaw/plugin-sdk/account-resolution";
import {
  listSignalAccountIds,
  resolveSignalAccount,
  type ResolvedSignalAccount,
} from "./accounts.js";

function resolveUnlistedSignalAccount(
  cfg: OpenClawConfig,
  requested: ResolvedSignalAccount,
): ResolvedSignalAccount {
  const fallback = resolveSignalAccount({ cfg });
  const sender = requested.config.account?.trim();
  if (
    fallback.enabled &&
    fallback.configured &&
    fallback.transport.kind !== "container" &&
    (!sender || sender === fallback.config.account?.trim()) &&
    new URL(fallback.baseUrl).href === new URL(requested.baseUrl).href
  ) {
    return fallback;
  }
  throw new Error(
    `Unknown Signal account "${requested.accountId}". Use a configured account: ${listSignalAccountIds(cfg).join(", ")}.`,
  );
}

export function resolveSignalRpcContext(
  opts: { cfg: OpenClawConfig; baseUrl?: string; account?: string; accountId?: string },
  accountInfo: ResolvedSignalAccount,
) {
  const baseUrlOverride = opts.baseUrl?.trim();
  const accountOverride = opts.account?.trim();
  const effectiveAccount =
    baseUrlOverride || listSignalAccountIds(opts.cfg).includes(accountInfo.accountId)
      ? accountInfo
      : resolveUnlistedSignalAccount(opts.cfg, accountInfo);
  const baseUrl = baseUrlOverride || effectiveAccount.baseUrl;
  if (!baseUrl) {
    throw new Error("Signal base URL is required");
  }
  const account = accountOverride || effectiveAccount.config.account?.trim() || undefined;
  return { baseUrl, account };
}
