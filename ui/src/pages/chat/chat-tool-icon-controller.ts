import { createMemo, createSignal, lazyModule, onCleanup } from "solid-js";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { scheduleChatOptionalRead } from "../../lib/chat/chat-read-scheduling.ts";
import { ConditionalGatewayRead, reconnectReadScope } from "../../lib/conditional-gateway-read.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";

const loadToolArtwork = lazyModule(() => import("./chat-tool-icon-artwork.ts"));

type PluginToolIcon = { url: string; branding?: boolean; onError: () => void };
export type PluginToolIcons = Pick<ReadonlyMap<string, PluginToolIcon>, "get"> & {
  requestArtwork?: (open: boolean) => void;
};

type ToolIconSource = {
  context: Pick<ApplicationContext, "resourceBasePath"> & {
    gateway: Pick<ApplicationContext["gateway"], "snapshot" | "connection" | "connectionRevision">;
  };
  session: { sessionKey: string; agentId?: string } | undefined;
};

export function createChatToolIcons(
  readSource: () => ToolIconSource,
  options?: { deferUntilDisclosure?: boolean },
): PluginToolIcons {
  const pluginReceipt = new ConditionalGatewayRead<PluginListResult>();
  const toolsReceipt = new ConditionalGatewayRead<ToolsEffectiveResult>();
  const readBinding = () => {
    const { context, session } = readSource();
    const { snapshot, connectionRevision: revision } = context.gateway;
    return snapshot.client &&
      session &&
      canCallGatewayMethod(snapshot, "plugins.list", "operator.read")
      ? { client: snapshot.client, session, revision, hello: snapshot.hello }
      : null;
  };
  type Binding = ReturnType<typeof readBinding>;
  const sameBinding = (a: Binding, b: Binding) =>
    a?.client === b?.client &&
    a?.revision === b?.revision &&
    a?.hello === b?.hello &&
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
    const [artworkRequested, setArtworkRequested] = createSignal(!options?.deferUntilDisclosure);
    const [toolKeys, setToolKeys] = createSignal(new Map<string, string[]>());
    const [urls, setUrls] = createSignal<Record<string, string>>({});
    const artwork = new Map<string, { pluginId: string; tool?: string; branding: boolean }>();
    // Request admission must see same-turn misses before Solid publishes icon data.
    const known = new Set<string>();
    const requested = new Set<string>();
    const pending = new Set<string>();
    const isCurrent = () => !disposed && sameBinding(owner, readBinding());
    let loader:
      | ReturnType<typeof import("./chat-tool-icon-artwork.ts").createToolArtworkLoader>
      | undefined;
    // Computation cleanup retires requests without publishing presentation state.
    onCleanup(() => {
      disposed = true;
      owner.controller.abort();
      loader?.reset();
    });

    function refresh() {
      const active = owner;
      if (!artworkRequested() || !isCurrent() || active.loading || pending.size === 0) {
        return;
      }
      // Remember misses and core/iconless tools. Newly displayed names refresh inventory.
      for (const name of pending) {
        known.add(name);
      }
      pending.clear();
      active.loading = true;
      const scope = reconnectReadScope(active.client, active.hello);
      const requestOptions = {
        client: active.client,
        scope,
        epoch: active.revision,
        isCurrent,
        signal: active.controller.signal,
      };
      void Promise.all([
        loadToolArtwork(),
        scheduleChatOptionalRead(
          active.client,
          async () => {
            requestOptions.signal.throwIfAborted();
            return toolsReceipt.read({
              ...requestOptions,
              method: "tools.effective",
              params: active.session,
              key: JSON.stringify([active.session.agentId, active.session.sessionKey]),
            });
          },
          requestOptions.signal,
        ),
        (active.plugins ??= scheduleChatOptionalRead(
          active.client,
          async () => {
            requestOptions.signal.throwIfAborted();
            return pluginReceipt.read({ ...requestOptions, method: "plugins.list", params: {} });
          },
          requestOptions.signal,
        ).catch((error: unknown) => {
          // A later newly displayed tool can recover metadata after a failed read.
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
          // Optional presentation keeps the existing symbol after a failed lookup.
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
      requestArtwork(open: boolean) {
        setArtworkRequested(open);
        if (open) {
          queueMicrotask(refresh);
        }
      },
      get(name: string) {
        if (!artworkRequested()) {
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
    requestArtwork: (open) => icons()?.requestArtwork(open),
    get: (name) => icons()?.get(name),
  };
}
