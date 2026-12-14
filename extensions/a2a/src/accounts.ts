import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { hasUnresolvedConfigValue } from "openclaw/plugin-sdk/gateway-config-runtime";
import type { A2aChannelConfig, ResolvedA2aChannelAccount } from "./types.js";

export function listA2aChannelAccountIds(cfg: OpenClawConfig): string[] {
  return cfg.channels?.a2a ? [DEFAULT_ACCOUNT_ID] : [];
}

export function resolveDefaultA2aChannelAccountId(): string {
  return DEFAULT_ACCOUNT_ID;
}

function withoutUnresolvedCredentials(cfg: OpenClawConfig, config: A2aChannelConfig) {
  const unresolvedPeers: string[] = [];
  const unresolvedOutboundPeers: string[] = [];
  const peers = config.peers;
  if (!peers) {
    return { config, unresolvedPeers, unresolvedOutboundPeers };
  }
  const available: NonNullable<A2aChannelConfig["peers"]> = {};
  for (const [peerName, peer] of Object.entries(peers)) {
    const base = ["channels", "a2a", "peers", peerName] as const;
    if (hasUnresolvedConfigValue(cfg, [...base, "token"])) {
      unresolvedPeers.push(peerName);
      continue;
    }
    if (peer.outboundToken && hasUnresolvedConfigValue(cfg, [...base, "outboundToken"])) {
      unresolvedOutboundPeers.push(peerName);
      const { outboundToken: _unresolved, ...rest } = peer;
      available[peerName] = rest;
      continue;
    }
    available[peerName] = peer;
  }
  return { config: { ...config, peers: available }, unresolvedPeers, unresolvedOutboundPeers };
}

export function resolveA2aChannelAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): ResolvedA2aChannelAccount {
  const { config, unresolvedPeers, unresolvedOutboundPeers } = withoutUnresolvedCredentials(
    params.cfg,
    params.cfg.channels?.a2a ?? {},
  );
  return {
    accountId: normalizeAccountId(params.accountId),
    enabled: config.enabled !== false,
    configured: Object.keys(config.peers ?? {}).length > 0,
    config,
    unresolvedPeers,
    unresolvedOutboundPeers,
  };
}

export { DEFAULT_ACCOUNT_ID };
