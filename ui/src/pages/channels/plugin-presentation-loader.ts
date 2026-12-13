import { createMemo, onSettled } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { projectMutableSource } from "../../lib/reactive/projection.ts";
import { PluginIconOwner, pluginIconFetchContext } from "../plugins/plugin-icon-owner.ts";
import {
  createChannelSettingsPresentation,
  type ChannelSettingsHooks,
} from "./channel-settings-presentation.tsx";

function prepareCatalog(result: PluginListResult) {
  const iconOwners = new Map<string, string>();
  for (const plugin of result.plugins) {
    if (!plugin.hasIcon) {
      continue;
    }
    iconOwners.set(plugin.id, plugin.id);
    for (const alias of plugin.channelIds ?? []) {
      if (!iconOwners.has(alias)) {
        iconOwners.set(alias, plugin.id);
      }
    }
  }
  return { result, iconOwners };
}

export function createChannelPluginPresentation(
  hooks: ChannelSettingsHooks & {
    getContext: () => ApplicationContext;
    getChannelIds: () => readonly string[];
    isConnected: () => boolean;
  },
) {
  const details = createChannelSettingsPresentation(hooks);
  let catalog: ReturnType<typeof prepareCatalog> | null = null;
  let iconUrls: Record<string, string> = {};
  let publish = () => {};
  const presentation = projectMutableSource(hooks, () => ({ catalog, iconUrls }));
  publish = presentation.publish;
  let request: { client: GatewayBrowserClient; controller: AbortController } | null = null;
  let disposed = false;
  const icons = new PluginIconOwner({
    getFetchContext: () => pluginIconFetchContext(hooks.getContext()),
    isConnected: hooks.isConnected,
    onUrlsChange: (urls) => {
      iconUrls = urls;
      if (!disposed) {
        publish();
      }
    },
  });
  const pluginIconUrls = createMemo(() => {
    const projected = presentation.read();
    const owners = projected.catalog?.iconOwners;
    return Object.fromEntries(
      owners
        ? hooks.getChannelIds().flatMap((channelId) => {
            const owner = owners.get(channelId);
            const url = owner !== undefined ? projected.iconUrls[owner] : undefined;
            return url === undefined ? [] : [[channelId, url] as const];
          })
        : [],
    );
  });

  function loadIcons(owners: ReadonlyMap<string, string>) {
    for (const channelId of hooks.getChannelIds()) {
      const owner = owners.get(channelId);
      if (owner !== undefined && !iconUrls[owner] && !icons.isLoading(owner)) {
        // A later channel refresh retries missing artwork.
        icons.invalidate(owner);
        icons.load(owner);
      }
    }
  }

  function ensure(client: GatewayBrowserClient | null) {
    const snapshot = hooks.getContext().gateway.snapshot;
    if (!client || snapshot.phase !== "connected") {
      return;
    }
    if (!hasOperatorReadAccess(snapshot.hello?.auth ?? null)) {
      reset();
      return;
    }
    if (catalog) {
      loadIcons(catalog.iconOwners);
      return;
    }
    if (request?.client === client) {
      return;
    }
    request?.controller.abort();
    const current = { client, controller: new AbortController() };
    request = current;
    void client
      .request<PluginListResult>("plugins.list", {}, { signal: current.controller.signal })
      .then((result) => {
        if (request !== current || hooks.getContext().gateway.snapshot.client !== client) {
          return;
        }
        catalog = prepareCatalog(result);
        publish();
        loadIcons(catalog.iconOwners);
      })
      .catch(() => {
        // Channel status metadata remains a complete fallback when catalog loading fails.
      })
      .finally(() => {
        if (request === current) {
          request = null;
        }
      });
  }

  function invalidateRequests() {
    request?.controller.abort();
    request = null;
    icons.reconcileKeys(new Set(Object.keys(iconUrls)));
  }

  function reset() {
    details.reset();
    invalidateRequests();
    catalog = null;
    icons.reset();
  }
  onSettled(() => () => {
    disposed = true;
    reset();
  });
  return {
    details,
    ensure,
    invalidateRequests,
    reset,
    get pluginCatalog() {
      return presentation.read().catalog?.result ?? null;
    },
    get pluginIconUrls() {
      return pluginIconUrls();
    },
  };
}
