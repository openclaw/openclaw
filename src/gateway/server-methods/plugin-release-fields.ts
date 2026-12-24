import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { PluginCatalogEntry } from "../../../packages/gateway-protocol/src/schema/plugins.js";

// Released clients validate closed objects, including entries returned by mutations.
export function pluginForClient<
  T extends Pick<PluginCatalogEntry, "id" | "clawhubFamily" | "clawhubRelease">,
>(plugin: T, caps: string[] | undefined) {
  if (
    hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.PLUGIN_CLAWHUB_RELEASE) ||
    !("clawhubFamily" in plugin || "clawhubRelease" in plugin)
  ) {
    return plugin;
  }
  const { clawhubFamily: _family, clawhubRelease: _release, ...legacy } = plugin;
  return legacy;
}
