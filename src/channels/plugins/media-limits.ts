import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAccountId } from "../../routing/session-key.js";

const MB = 1024 * 1024;

/** Config keys that only change media caps, which channels read live; list them in `reload.noopPrefixes`. */
export function channelMediaLimitReloadPrefixes(channel: string): string[] {
  return ["agents.defaults", `channels.${channel}`, `channels.${channel}.accounts.*`].map(
    (prefix) => `${prefix}.mediaMaxMb`,
  );
}

/** @deprecated Shipped SDK contract; use `resolveChannelMediaLimit` (`plugin-sdk/media-store`). */
export function resolveChannelMediaMaxBytes(params: {
  cfg: OpenClawConfig;
  // Channel-specific config lives under different keys; keep this helper generic
  // so shared plugin helpers don't need channel-id branching.
  resolveChannelLimitMb: (params: { cfg: OpenClawConfig; accountId: string }) => number | undefined;
  accountId?: string | null;
}): number | undefined {
  const accountId = normalizeAccountId(params.accountId);
  const channelLimit = params.resolveChannelLimitMb({
    cfg: params.cfg,
    accountId,
  });
  const limitMb = channelLimit || params.cfg.agents?.defaults?.mediaMaxMb;
  return limitMb ? Math.floor(limitMb * MB) : undefined;
}
