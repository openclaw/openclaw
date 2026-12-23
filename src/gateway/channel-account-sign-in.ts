import { isDeepStrictEqual } from "node:util";
import { isChannelAccountExplicitlyDisabled } from "../channels/account-config-enabled.js";
import { getLoadedChannelPluginForRead } from "../channels/plugins/registry-loaded.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { findActiveDegradedSecretOwner } from "../secrets/runtime-degraded-state.js";
import { readPublishedChannelAccountReadiness } from "./channel-account-readiness.js";

export type ChannelAccountSignIn = "available" | "unknown" | "logged-out" | "unavailable";

/**
 * Whether a linked chat account still lets its person in, from the channel manager's last start
 * decision. Reads memory only. A stopped or restarting account still counts. Without a decision,
 * or without the channel's plugin, the answer is unknown.
 */
export function readChannelAccountSignIn(
  cfg: OpenClawConfig,
  channel: string,
  accountId: string,
): ChannelAccountSignIn {
  if (isChannelAccountExplicitlyDisabled({ cfg, channel, accountId })) {
    return "unavailable";
  }
  const plugin = getLoadedChannelPluginForRead(channel);
  if (!plugin) {
    return "unknown";
  }
  const id = normalizeAccountId(accountId);
  let listed: string | undefined;
  try {
    listed = plugin.config.listAccountIds(cfg).find((entry) => normalizeAccountId(entry) === id);
  } catch {
    return "unknown";
  }
  if (listed === undefined) {
    return "unavailable";
  }
  if (findActiveDegradedSecretOwner("account", `${channel}:${id}`)) {
    return "unknown";
  }
  if (!plugin.gateway?.startAccount) {
    return "available";
  }
  const published = readPublishedChannelAccountReadiness(channel, listed);
  if (
    !published ||
    !isDeepStrictEqual(published.cfg.channels?.[channel], cfg.channels?.[channel])
  ) {
    return "unknown";
  }
  const { readiness } = published;
  switch (readiness.state) {
    case "ready":
      return published.linked === false ? "logged-out" : "available";
    case "disabled":
      return "unavailable";
    case "unconfigured":
      return readiness.credentialUnresolved ? "unknown" : "unavailable";
    case "unlinked":
      return readiness.linked === false ? "logged-out" : "unknown";
    case "credential-unavailable":
      return "unknown";
  }
  return readiness satisfies never;
}
