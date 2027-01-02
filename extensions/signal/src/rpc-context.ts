import type { OpenClawConfig } from "openclaw/plugin-sdk/account-resolution";
import {
  listSignalAccountIds,
  resolveSignalAccount,
  type ResolvedSignalAccount,
} from "./accounts.js";
import { resolveLocalSignalTransportPort } from "./transport-policy.js";

function assertSignalEndpointConfigured(cfg: OpenClawConfig, accountInfo: ResolvedSignalAccount) {
  const configuredIds = listSignalAccountIds(cfg);
  if (configuredIds.includes(accountInfo.accountId)) {
    return;
  }
  const port = resolveLocalSignalTransportPort(accountInfo.baseUrl);
  const usesConfiguredEndpoint = configuredIds.some((accountId) => {
    const { baseUrl, transport } = resolveSignalAccount({ cfg, accountId });
    return transport.kind !== "container" && resolveLocalSignalTransportPort(baseUrl) === port;
  });
  if (!usesConfiguredEndpoint) {
    throw new Error(
      `Unknown Signal account "${accountInfo.accountId}". Use a configured account: ${configuredIds.join(", ")}.`,
    );
  }
}

export function resolveSignalRpcContext(
  opts: { cfg: OpenClawConfig; baseUrl?: string; account?: string; accountId?: string },
  accountInfo: ResolvedSignalAccount,
) {
  const baseUrlOverride = opts.baseUrl?.trim();
  if (!baseUrlOverride) {
    assertSignalEndpointConfigured(opts.cfg, accountInfo);
  }
  const accountOverride = opts.account?.trim();
  const baseUrl = baseUrlOverride || accountInfo.baseUrl;
  if (!baseUrl) {
    throw new Error("Signal base URL is required");
  }
  const account = accountOverride || accountInfo.config.account?.trim() || undefined;
  return { baseUrl, account };
}
