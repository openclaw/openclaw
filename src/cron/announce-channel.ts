import { resolveTargetPrefixedChannel } from "../infra/outbound/channel-target-prefix.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import type { CronMessageChannel } from "./types.js";

/** A provider-prefixed recipient selects its channel even when the job leaves it at last. */
export function resolveAnnounceChannel(
  params: { channel?: CronMessageChannel; to?: string },
  fallbackChannel: CronMessageChannel = "last",
): CronMessageChannel {
  const channel = normalizeMessageChannel(params.channel);
  if (channel && channel !== "last") {
    return channel;
  }
  return resolveTargetPrefixedChannel(params.to) ?? fallbackChannel;
}
