import type { OpenClawConfig } from "openclaw/plugin-sdk/account-resolution";
import { listSignalAccountIds, type ResolvedSignalAccount } from "./accounts.js";

export function resolveSignalRpcContext(
  opts: { cfg: OpenClawConfig; baseUrl?: string; account?: string; accountId?: string },
  accountInfo: ResolvedSignalAccount,
) {
  const baseUrlOverride = opts.baseUrl?.trim();
  const configuredIds = listSignalAccountIds(opts.cfg);
  if (!baseUrlOverride && !configuredIds.includes(accountInfo.accountId)) {
    throw new Error(
      `Unknown Signal account "${accountInfo.accountId}". Use a configured account: ${configuredIds.join(", ")}.`,
    );
  }
  const accountOverride = opts.account?.trim();
  const baseUrl = baseUrlOverride || accountInfo.baseUrl;
  if (!baseUrl) {
    throw new Error("Signal base URL is required");
  }
  const account = accountOverride || accountInfo.config.account?.trim() || undefined;
  return { baseUrl, account };
}
