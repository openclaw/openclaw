import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import {
  resolveOutboundTargetWithPlugin,
  type OutboundTargetResolution,
  type ResolveOutboundTargetParams,
} from "./targets-resolve-shared.js";

export async function tryResolveLoadedOutboundTarget(
  params: ResolveOutboundTargetParams,
): Promise<OutboundTargetResolution | undefined> {
  return resolveOutboundTargetWithPlugin({
    plugin: getLoadedChannelPluginForRead(params.channel),
    target: params,
  });
}
