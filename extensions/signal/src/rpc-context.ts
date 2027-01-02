import type { OpenClawConfig } from "openclaw/plugin-sdk/account-resolution";
import {
  listSignalAccountIds,
  resolveSignalAccount,
  type ResolvedSignalAccount,
} from "./accounts.js";
import { normalizeSignalTransportUrl } from "./transport-url.js";

function resolveUnlistedSignalAccount(
  cfg: OpenClawConfig,
  requested: ResolvedSignalAccount,
): ResolvedSignalAccount {
  const fallback = resolveSignalAccount({ cfg });
  const { transport } = fallback;
  const isEligible = fallback.enabled && fallback.configured && transport.kind !== "container";
  const usesSocket = transport.kind === "managed-native" && transport.socketPath !== undefined;
  const sameSender =
    !requested.config.account || requested.config.account === fallback.config.account;
  if (isEligible && !usesSocket && sameSender) {
    const reachableUrl = normalizeSignalTransportUrl(fallback.baseUrl).replace(
      /^http:\/\/(?:localhost|0\.0\.0\.0|\[::\]):/,
      "http://127.0.0.1:",
    );
    if (reachableUrl === requested.baseUrl) {
      return fallback;
    }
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
