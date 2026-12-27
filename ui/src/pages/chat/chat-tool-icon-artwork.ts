import { isKnownCoreToolId } from "../../../../src/agents/core-tool-facts.ts";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { fetchPluginActivityIconBlobUrl, fetchPluginIconBlobUrl } from "../plugins/icon-loader.ts";
import { pluginIconFetchContext, PluginIconOwner } from "../plugins/plugin-icon-owner.ts";

type Artwork = Map<string, { pluginId: string; tool?: string; branding: boolean }>;

export function createToolArtworkLoader(
  readContext: () => Parameters<typeof pluginIconFetchContext>[0],
  isCurrent: () => boolean,
  artwork: Artwork,
  onUnavailable: () => void,
  onUrlsChange: (urls: Record<string, string>) => void,
) {
  return new PluginIconOwner({
    getFetchContext: () => pluginIconFetchContext(readContext()),
    isConnected: isCurrent,
    fetchIcon: (key, context, signal) => {
      const icon = artwork.get(key);
      return icon
        ? icon.branding
          ? fetchPluginIconBlobUrl({ ...context, pluginId: icon.pluginId, signal })
          : fetchPluginActivityIconBlobUrl({ ...context, ...icon, signal })
        : Promise.resolve(null);
    },
    onUnavailable,
    onUrlsChange,
  });
}

export function resolveToolArtwork(
  tools: ToolsEffectiveResult,
  plugins: PluginListResult,
  artwork: Artwork,
) {
  const availableIcons = new Map(
    plugins.plugins.map((plugin) => [
      plugin.id,
      {
        branding: plugin.hasToolBrandIcon,
        installedIcon: plugin.installed && plugin.origin !== "bundled" && plugin.hasIcon,
        default: plugin.hasActivityIcon,
        tools: new Set(plugin.activityIconTools),
      },
    ]),
  );
  const keys = new Map<string, string[]>();
  artwork.clear();
  artwork.clear();
  for (const group of tools.groups) {
    for (const tool of group.tools) {
      const pluginId = tool.pluginId;
      const mcp = tool.source === "mcp";
      const available =
        pluginId && !(mcp && pluginId === "bundle-mcp") ? availableIcons.get(pluginId) : undefined;
      const override = available?.tools.has(tool.id) ? tool.id : undefined;
      const candidates: string[] = [];
      if (pluginId && tool.source !== "core") {
        const brand =
          available?.branding ||
          (mcp && available?.installedIcon && !override && !available.default);
        if (brand && !isKnownCoreToolId(tool.id)) {
          const key = JSON.stringify([pluginId, "brand"]);
          artwork.set(key, { pluginId, branding: true });
          candidates.push(key);
        }
        if (override || available?.default) {
          const key = JSON.stringify([pluginId, "activity", override ?? null]);
          artwork.set(key, { pluginId, tool: override, branding: false });
          candidates.push(key);
        }
      }
      keys.set(tool.id, candidates);
    }
  }

  return keys;
}
