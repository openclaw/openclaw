import { createMemo, createSignal, lazyModule, onCleanup } from "solid-js";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { canPresentGatewayMethod } from "../../lib/gateway-methods.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";

const loadToolArtwork = lazyModule(() => import("./chat-tool-icon-artwork.ts"));

type PluginToolIcon = { url: string; branding?: boolean; onError: () => void };
export type PluginToolIcons = {
  get(name: string, mode?: "cached" | "open"): PluginToolIcon | undefined;
};

type ToolIconSource = {
  context: Pick<ApplicationContext, "resourceBasePath"> & {
    gateway: Pick<ApplicationContext["gateway"], "snapshot" | "connection" | "connectionRevision">;
  };
  session: { sessionKey: string; agentId?: string } | undefined;
};

export function createChatToolIcons(
  readSource: () => ToolIconSource,
  isPresented: () => boolean = () => true,
): PluginToolIcons {
  const readBinding = () => {
    const { context, session } = readSource();
    const { snapshot } = context.gateway;
    return snapshot.client &&
      session &&
      !snapshot.accessLost &&
      !snapshot.client.offlineRecoveryRetired &&
      (snapshot.phase === "connected" || snapshot.phase === "reconnecting") &&
      canPresentGatewayMethod(snapshot, "plugins.list", "operator.read") &&
      canPresentGatewayMethod(snapshot, "tools.effective", "operator.read")
      ? {
          client: snapshot.client,
          session,
          scope: gatewayPresentationScope(context.gateway),
          bootId: snapshot.hello?.server?.bootId ?? snapshot.hello,
          generation: snapshot.pluginCapabilities?.generation ?? snapshot.hello,
        }
      : null;
  };
  type Binding = ReturnType<typeof readBinding>;
  const sameBinding = (a: Binding, b: Binding) =>
    a?.client === b?.client &&
    a?.scope === b?.scope &&
    a?.bootId === b?.bootId &&
    a?.generation === b?.generation &&
    a?.session.sessionKey === b?.session.sessionKey &&
    a?.session.agentId === b?.session.agentId;
  const binding = createMemo(readBinding, { equals: sameBinding });
  const socket = createMemo(() => {
    const { snapshot } = readSource().context.gateway;
    return snapshot.phase === "connected" ? snapshot.hello : null;
  });
  const settled = createMemo(() => {
    const current = binding();
    if (!current) {
      return undefined;
    }
    const [toolKeys, setToolKeys] = createSignal(new Map<string, string[]>());
    const [urls, setUrls] = createSignal<Record<string, string>>({});
    const artwork = new Map<string, { pluginId: string; tool?: string; branding: boolean }>();
    let retired = false;
    let loader: ReturnType<typeof start> | undefined;
    const connection = createMemo(() => {
      const hello = socket();
      if (hello && isPresented()) {
        onCleanup(() => loader?.reconcileKeys(new Set(Object.keys(urls()))));
      }
      return hello;
    });
    const valid = () => !retired && Boolean(connection()) && sameBinding(current, readBinding());
    const start = ({ createToolArtworkLoader }: Awaited<ReturnType<typeof loadToolArtwork>>) =>
      createToolArtworkLoader(
        () => readSource().context,
        () => valid() && isPresented(),
        artwork,
        () => setUrls((previous) => ({ ...previous })),
        (next) => {
          if (!retired) {
            setUrls(next);
          }
        },
      );
    onCleanup(() => {
      retired = true;
      loader?.reset();
    });
    return {
      current,
      valid,
      toolKeys,
      setToolKeys,
      urls,
      artwork,
      opened: new Set<string>(),
      loader: () => loader,
      ensureLoader: (module: Awaited<ReturnType<typeof loadToolArtwork>>) =>
        (loader ??= start(module)),
    };
  });
  const icons = createMemo(() => {
    const state = settled();
    const hello = socket();
    if (!state || !hello) {
      return undefined;
    }
    const { current, valid, toolKeys, setToolKeys, urls, artwork, loader, ensureLoader } = state;
    const owner: NonNullable<Binding> & {
      controller: AbortController;
      plugins?: Promise<PluginListResult>;
      loading?: boolean;
    } = { ...current, controller: new AbortController() };
    let disposed = false;
    const known = new Set<string>();
    const requested = state.opened;
    const pending = new Set<string>();
    const isCurrent = () => !disposed && valid() && hello === socket();
    onCleanup(() => {
      disposed = true;
      owner.controller.abort();
    });

    function refresh() {
      const active = owner;
      if (!isCurrent() || active.loading || pending.size === 0) {
        return;
      }
      if (!isPresented()) {
        pending.clear();
        return;
      }
      for (const name of pending) {
        known.add(name);
      }
      pending.clear();
      active.loading = true;
      const options = { signal: active.controller.signal };
      void Promise.all([
        loadToolArtwork(),
        active.client.request<ToolsEffectiveResult>("tools.effective", active.session, options),
        (active.plugins ??= active.client
          .request<PluginListResult>("plugins.list", {}, options)
          .catch((error: unknown) => {
            active.plugins = undefined;
            throw error;
          })),
      ])
        .then(([module, tools, plugins]) => {
          if (!isCurrent()) {
            return;
          }
          const currentLoader = ensureLoader(module);
          const keys = module.resolveToolArtwork(tools, plugins, artwork);
          known.forEach((name) => keys.set(name, keys.get(name) ?? []));
          for (const key of keys.keys()) {
            pending.delete(key);
          }
          setToolKeys(keys);
          currentLoader.reconcileKeys(new Set(artwork.keys()));
          if (!isPresented()) {
            return;
          }
          for (const name of requested) {
            const key = keys.get(name)?.[0];
            if (key) {
              currentLoader.load(key);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          if (disposed) {
            return;
          }
          active.loading = false;
          refresh();
        });
    }

    return {
      get(name: string, mode?: "cached" | "open") {
        const keys = toolKeys();
        const images = urls();
        const cached = mode === "cached";
        if (!isCurrent() || !isPresented() || (cached && !requested.has(name))) {
          return undefined;
        }
        requested.add(name);
        const retry = mode === "open" && !owner.loading;
        if (!cached && !keys.has(name) && (retry || !known.has(name))) {
          const scheduled = pending.size > 0;
          pending.add(name);
          if (!scheduled) {
            queueMicrotask(refresh);
          }
        }
        const currentLoader = loader();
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
  return { get: (name, mode) => icons()?.get(name, mode) };
}
