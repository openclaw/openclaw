import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { getBundledChannelPlugin } from "./bundled.js";
import {
  getLoadedChannelPluginById,
  getLoadedChannelPluginEntryById,
  listLoadedChannelPlugins,
} from "./registry-loaded.js";
import type { AnyChannelPlugin } from "./types.plugin.js";
import type { ChannelId } from "./types.public.js";

export { normalizeAnyChannelId as normalizeChannelId } from "../registry.js";

export const listChannelPlugins = (): AnyChannelPlugin[] => listLoadedChannelPlugins();

export function getLoadedChannelPlugin(id: ChannelId): AnyChannelPlugin | undefined {
  return getLoadedChannelPluginById(id);
}

export function resolveChannelPluginRegistration(
  id: ChannelId,
  options: { loadedOnly?: boolean } = {},
  requestScope = getPluginRuntimeGatewayRequestScope(),
):
  | {
      plugin: AnyChannelPlugin;
      origin?: string;
      captureReadAuthority?: () => (() => boolean) | undefined;
      resolveChannelRuntime?: NonNullable<
        ReturnType<typeof getLoadedChannelPluginEntryById>
      >["resolveChannelRuntime"];
    }
  | undefined {
  const resolvedId = normalizeOptionalString(id) ?? "";
  if (!resolvedId) {
    return undefined;
  }
  const scopedRegistry = requestScope?.pluginRegistry;
  const scopedEntry = scopedRegistry
    ? getLoadedChannelPluginEntryById(resolvedId, scopedRegistry)
    : undefined;
  const loadedEntry = scopedEntry ?? getLoadedChannelPluginEntryById(resolvedId);
  if (loadedEntry) {
    const origin = normalizeOptionalString(loadedEntry.origin);
    return {
      plugin: loadedEntry.plugin,
      ...(loadedEntry.resolveChannelRuntime
        ? { resolveChannelRuntime: loadedEntry.resolveChannelRuntime }
        : {}),
      ...(origin ? { origin } : {}),
      ...((!scopedRegistry || scopedEntry) && loadedEntry.captureReadAuthority
        ? { captureReadAuthority: loadedEntry.captureReadAuthority }
        : {}),
    };
  }
  if (options.loadedOnly) {
    return undefined;
  }
  const plugin = getBundledChannelPlugin(resolvedId);
  return plugin ? { plugin, origin: "bundled" } : undefined;
}

export function getChannelPlugin(id: ChannelId): AnyChannelPlugin | undefined {
  return resolveChannelPluginRegistration(id)?.plugin;
}
