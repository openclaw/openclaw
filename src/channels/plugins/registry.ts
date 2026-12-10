/** Active channel plugin registry with bundled fallback. */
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

/**
 * Returns a loaded channel plugin without falling back to bundled metadata.
 */
export function getLoadedChannelPlugin(id: ChannelId): AnyChannelPlugin | undefined {
  return getLoadedChannelPluginById(id);
}

/**
 * Resolves the active channel implementation together with host-owned provenance.
 */
export function resolveChannelPluginRegistration(
  id: ChannelId,
  options: { loadedOnly?: boolean } = {},
  requestScope = getPluginRuntimeGatewayRequestScope() ?? null,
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
  // Resolve implementation and provenance together. Loaded overrides win and
  // must never borrow bundled authority from the fallback with the same id.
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
      // An explicit scope cannot borrow an official grant from a root fallback.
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

/**
 * Returns the active channel plugin, with bundled fallback for built-in channels.
 */
export function getChannelPlugin(id: ChannelId): AnyChannelPlugin | undefined {
  return resolveChannelPluginRegistration(id)?.plugin;
}
