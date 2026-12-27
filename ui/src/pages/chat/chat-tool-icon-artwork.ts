import { isKnownCoreToolId } from "../../../../src/agents/core-tool-facts.ts";
import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { fetchPluginActivityIconBlobUrl, fetchPluginIconBlobUrl } from "../plugins/icon-loader.ts";
import { pluginIconFetchContext, PluginIconOwner } from "../plugins/plugin-icon-owner.ts";

type Artwork = Map<string, { pluginId: string; tool?: string; branding: boolean }>;

function createToolArtworkLoader(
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

function resolveToolArtwork(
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

export function createToolArtwork(
  owner: { client: GatewayBrowserClient; session: { sessionKey: string; agentId?: string } },
  readContext: () => Parameters<typeof pluginIconFetchContext>[0],
  socket: () => GatewayHelloOk | null,
  isPresented: () => boolean,
  notify: () => void,
) {
  const artwork: Artwork = new Map();
  let keys = new Map<string, string[]>();
  const pending = new Set<string>();
  const requested = new Set<string>();
  let urls: Record<string, string> = {};
  let plugins: PluginListResult | undefined;
  let active = socket();
  let controller: AbortController | undefined;
  const loader = createToolArtworkLoader(
    readContext,
    () => active !== null && active === socket(),
    artwork,
    notify,
    (next) => {
      urls = next;
      if (active) {
        notify();
      }
    },
  );

  async function refresh() {
    if (controller || !pending.size) {
      return;
    }
    const hello = socket();
    if (!hello || hello !== active || !isPresented()) {
      pending.forEach((name) => requested.delete(name));
      pending.clear();
      return;
    }
    const batch = [...pending];
    pending.clear();
    const request = new AbortController();
    controller = request;
    const options = { signal: request.signal };
    try {
      const [tools, inventory] = await Promise.allSettled([
        owner.client.request<ToolsEffectiveResult>("tools.effective", owner.session, options),
        plugins ?? owner.client.request<PluginListResult>("plugins.list", {}, options),
      ]);
      if (request.signal.aborted || socket() !== hello || inventory.status === "rejected") {
        return;
      }
      plugins = inventory.value;
      if (tools.status === "rejected") {
        return;
      }
      const resolved = resolveToolArtwork(tools.value, plugins, artwork);
      for (const name of [...keys.keys(), ...batch]) {
        if (!resolved.has(name)) {
          resolved.set(name, []);
        }
      }
      keys = resolved;
      keys.forEach((_, name) => pending.delete(name));
      loader.reconcileKeys(new Set(artwork.keys()));
      notify();
      if (isPresented()) {
        for (const name of requested) {
          const key = resolved.get(name)?.[0];
          if (key) {
            loader.load(key);
          }
        }
      }
    } finally {
      if (controller === request) {
        controller = undefined;
        schedule();
      }
    }
  }

  function schedule() {
    if (pending.size && !controller) {
      queueMicrotask(() => void refresh().catch(() => {}));
    }
  }
  return {
    dispose() {
      active = null;
      controller?.abort();
      loader.reset();
    },
    get(name: string, current: GatewayHelloOk) {
      if (active !== current) {
        active = current;
        controller?.abort();
        controller = undefined;
        plugins = undefined;
        requested.clear();
        pending.clear();
        loader.reconcileKeys(new Set(Object.keys(urls)));
      }
      if (!keys.has(name) && !requested.has(name)) {
        pending.add(name);
        if (pending.size === 1) {
          schedule();
        }
      }
      requested.add(name);
      for (const key of keys.get(name) ?? []) {
        if (!loader.isUnavailable(key)) {
          loader.load(key);
          const url = urls[key];
          return url
            ? { url, branding: artwork.get(key)?.branding, onError: () => loader.handleError(key) }
            : undefined;
        }
      }
      return undefined;
    },
  };
}
