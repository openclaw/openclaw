import { getLoadedChannelPlugin } from "./plugins/index.js";
import type { ChannelThreadingAdapter } from "./plugins/types.core.js";

export function getLoadedChannelThreadingAdapter(
  channel?: string | null,
): ChannelThreadingAdapter | undefined {
  if (!channel) {
    return undefined;
  }
  return getLoadedChannelPlugin(channel)?.threading;
}

export function resolveChannelThreadAddressing(channel?: string | null): "address" | "message" {
  return getLoadedChannelThreadingAdapter(channel)?.threadAddressing ?? "address";
}
