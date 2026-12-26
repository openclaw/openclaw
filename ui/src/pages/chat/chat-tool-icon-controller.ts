import { createMemo, createSignal, lazyModule, onCleanup } from "solid-js";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";

const loadToolArtwork = lazyModule(() => import("./chat-tool-icon-artwork.ts"));

type PluginToolIcon = { url: string; branding?: boolean; onError: () => void };
export type PluginToolIcons = Pick<ReadonlyMap<string, PluginToolIcon>, "get"> & {
  activate?: () => void;
};

type ToolIconSource = {
  context: Pick<ApplicationContext, "resourceBasePath"> & {
    gateway: Pick<ApplicationContext["gateway"], "snapshot" | "connection" | "connectionRevision">;
  };
  session: { sessionKey: string; agentId?: string } | undefined;
};

export function createChatToolIcons(
  readSource: () => ToolIconSource,
  isLiveTool?: (name: string) => boolean,
) {
  const readBinding = () => {
    const { context, session } = readSource();
    const { snapshot, connectionRevision: revision } = context.gateway;
    return snapshot.client &&
      session &&
      canCallGatewayMethod(snapshot, "plugins.list", "operator.read") &&
      canCallGatewayMethod(snapshot, "tools.effective", "operator.read")
      ? {
          client: snapshot.client,
          session,
          revision,
          hello: snapshot.hello,
          generation: snapshot.pluginCapabilities?.generation,
        }
      : null;
  };
  type Binding = ReturnType<typeof readBinding>;
  const sameBinding = (a: Binding, b: Binding) =>
    a?.client === b?.client &&
    a?.revision === b?.revision &&
    a?.hello === b?.hello &&
    a?.generation === b?.generation &&
    a?.session.sessionKey === b?.session.sessionKey &&
    a?.session.agentId === b?.session.agentId;
  const binding = createMemo(readBinding, { equals: sameBinding });
  const icons = createMemo(() => {
    const current = binding();
    if (!current) {
      return undefined;
    }
    const owner: NonNullable<Binding> & {
      controller: AbortController;
      plugins?: Promise<PluginListResult>;
      tools?: Promise<ToolsEffectiveResult>;
      loading?: boolean;
    } = { ...current, controller: new AbortController() };
    let disposed = false;
    let failed = false;
    const [enabled, setEnabled] = createSignal(false);
    const [toolKeys, setToolKeys] = createSignal(new Map<string, string[]>());
    const [urls, setUrls] = createSignal<Record<string, string>>({});
    const artwork = new Map<string, { pluginId: string; tool?: string; branding: boolean }>();
    const known = new Set<string>();
    const requested = new Set<string>();
    const pending = new Set<string>();
    const isCurrent = () => !disposed && sameBinding(owner, readBinding());
    let loader:
      | ReturnType<typeof import("./chat-tool-icon-artwork.ts").createToolArtworkLoader>
      | undefined;
    onCleanup(() => {
      disposed = true;
      owner.controller.abort();
      loader?.reset();
    });

    function refresh() {
      const active = owner;
      if (!isCurrent() || active.loading || pending.size === 0) {
        return;
      }
      for (const name of pending) {
        known.add(name);
      }
      pending.clear();
      active.loading = true;
      failed = false;
      const options = { signal: active.controller.signal };
      void Promise.all([
        loadToolArtwork(),
        (active.tools ??= active.client
          .request<ToolsEffectiveResult>("tools.effective", active.session, options)
          .finally(() => {
            active.tools = undefined;
          })),
        (active.plugins ??= active.client
          .request<PluginListResult>("plugins.list", {}, options)
          .catch((error: unknown) => {
            active.plugins = undefined;
            throw error;
          })),
      ])
        .then(([{ createToolArtworkLoader, resolveToolArtwork }, tools, plugins]) => {
          if (!isCurrent()) {
            return;
          }
          loader ??= createToolArtworkLoader(
            () => readSource().context,
            isCurrent,
            artwork,
            () => setUrls((previous) => ({ ...previous })),
            (next) => {
              if (!disposed) {
                setUrls(next);
              }
            },
          );
          const keys = resolveToolArtwork(tools, plugins, artwork);
          for (const key of keys.keys()) {
            known.add(key);
            pending.delete(key);
          }
          setToolKeys((previous) => new Map([...previous, ...keys]));
          loader.reconcileKeys(new Set(artwork.keys()));
          for (const name of requested) {
            const key = keys.get(name)?.[0];
            if (key) {
              loader.load(key);
            }
          }
        })
        .catch(() => {
          failed = true;
        })
        .finally(() => {
          if (disposed) {
            return;
          }
          active.loading = false;
          refresh();
        });
    }

    return {
      activate() {
        if (!isCurrent()) {
          return;
        }
        setEnabled(true);
        if (failed) {
          for (const name of requested) {
            pending.add(name);
          }
          refresh();
        }
      },
      get(name: string) {
        if (!enabled() && !requested.has(name) && !isLiveTool?.(name)) {
          return undefined;
        }
        const keys = toolKeys();
        const images = urls();
        if (!isCurrent()) {
          return undefined;
        }
        requested.add(name);
        if (!known.has(name)) {
          const scheduled = pending.size > 0;
          pending.add(name);
          if (!scheduled) {
            queueMicrotask(refresh);
          }
        }
        const currentLoader = loader;
        if (!currentLoader) {
          return undefined;
        }
        for (const key of keys.get(name) ?? []) {
          if (currentLoader.isUnavailable(key)) {
            continue;
          }
          currentLoader.load(key);
          const url = images[key];
          return url
            ? {
                url,
                branding: artwork.get(key)?.branding,
                onError: () => currentLoader.handleError(key),
              }
            : undefined;
        }
        return undefined;
      },
    };
  });
  return {
    get: (name: string) => icons()?.get(name),
    activate: () => icons()?.activate(),
  };
}
