import { createMemo, createSignal, lazyModule, onCleanup } from "solid-js";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope as scopeOf } from "../../app/gateway-presentation-scope.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { projectPresentation } from "../../lib/reactive/presentation.ts";

const loadToolArtwork = lazyModule(() => import("./chat-tool-icon-artwork.ts"));

type PluginToolIcon = { url: string; branding?: boolean; onError: () => void };
export type PluginToolIcons = Pick<ReadonlyMap<string, PluginToolIcon>, "get"> & {
  open?(name: string): void;
  shown?: (name: string) => void;
  retire?(): void;
  reveal?(groups: readonly object[], frame: object): void;
  forGroup?(group: object, frame: object): PluginToolIcons | undefined;
};

type View = { pane: { element: Node; conversationPresented: boolean }; live: () => boolean };
type ToolIconSource = {
  context: Pick<ApplicationContext, "resourceBasePath"> & {
    gateway: Pick<ApplicationContext["gateway"], "snapshot" | "connection" | "connectionRevision">;
  };
  session: { sessionKey: string; agentId?: string } | undefined;
};

export function createChatToolIcons(readSource: () => ToolIconSource, ui?: View) {
  const pane = ui && { owner: ui.pane.element, isPresented: () => ui.pane.conversationPresented };
  const { read } = projectPresentation(pane ?? true);
  const isPresented = () => read() && ui?.live() !== false;
  const readBinding = () => {
    const { context, session } = readSource();
    const { snapshot } = context.gateway;
    const { hello } = snapshot;
    const generation = snapshot.pluginCapabilities?.generation;
    return snapshot.client &&
      session &&
      !snapshot.accessLost &&
      !snapshot.client.offlineRecoveryRetired &&
      canCallGatewayMethod(snapshot, "tools.effective", "operator.read") &&
      canCallGatewayMethod(snapshot, "plugins.list", "operator.read")
      ? { client: snapshot.client, session, hello, generation, revision: scopeOf(context.gateway) }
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
      loading?: boolean;
    } = { ...current, controller: new AbortController() };
    let disposed = false;
    const [toolKeys, setToolKeys] = createSignal(new Map<string, string[]>());
    const [urls, setUrls] = createSignal<Record<string, string>>({});
    const artwork = new Map<string, { pluginId: string; tool?: string; branding: boolean }>();
    const known = new Set<string>();
    const requested = new Set<string>();
    const pending = new Set<string>();
    const reopened = new Set<string>();
    const retryImages = (keys?: string[]) =>
      keys?.forEach((key) => loader?.isUnavailable(key) && loader.invalidate(key));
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
      if (!isPresented()) {
        pending.forEach((name) => requested.delete(name));
        pending.clear();
        reopened.clear();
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
        .then(([{ createToolArtworkLoader, resolveToolArtwork }, tools, plugins]) => {
          if (!isCurrent()) {
            return;
          }
          loader ??= createToolArtworkLoader(
            () => readSource().context,
            () => isCurrent() && isPresented(),
            artwork,
            () => setUrls((previous) => ({ ...previous })),
            (next) => {
              if (!disposed) {
                setUrls(next);
              }
            },
          );
          const keys = resolveToolArtwork(tools, plugins, artwork);
          reopened.forEach((name) => retryImages(keys.get(name)));
          for (const key of keys.keys()) {
            pending.delete(key);
          }
          setToolKeys(keys);
          loader.reconcileKeys(new Set(artwork.keys()));
          for (const name of isPresented() ? requested : []) {
            const key = keys.get(name)?.[0];
            if (key) {
              loader.load(key);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          if (disposed) {
            return;
          }
          active.loading = false;
          reopened.clear();
          refresh();
        });
    }

    return {
      pause: () =>
        loader?.reconcileKeys(new Set([...artwork.keys()].filter((id) => !loader?.isLoading(id)))),
      get(name: string, mode?: "cached" | "open") {
        const keys = toolKeys();
        const images = urls();
        const admitted = requested.has(name);
        if (!isCurrent() || !isPresented() || (mode === "cached" && !admitted)) {
          return undefined;
        }
        requested.add(name);
        const opening = mode === "open";
        const retry = opening && !owner.loading;
        const revalidate = opening && loader && owner.generation === undefined;
        if (revalidate || (mode !== "cached" && !keys.has(name) && (retry || !known.has(name)))) {
          if (revalidate) {
            reopened.add(name);
            setToolKeys((previous) => new Map(previous).set(name, []));
            if (owner.loading) {
              return undefined;
            }
            owner.plugins = undefined;
          }
          const scheduled = pending.size > 0;
          pending.add(name);
          if (!scheduled) {
            queueMicrotask(refresh);
          }
          return undefined;
        }
        retryImages(opening ? keys.get(name) : undefined);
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
          if (url && opening && !admitted) {
            setUrls((previous) => ({ ...previous }));
          }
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
  const active = createMemo(() => {
    const current = isPresented() ? icons() : undefined;
    onCleanup(() => current?.pause());
    return current;
  });
  return { get: (name: string, mode?: "open" | "cached") => active()?.get(name, mode) };
}
