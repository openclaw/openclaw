import { createMemo, createSignal, lazyModule, onCleanup } from "solid-js";
import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { resolveSessionLaunchPresentation } from "./chat-spawned-subagent.ts";
import { showsAvatar } from "./components/chat-activity-operations.ts";
import type { segmentActivityGroup } from "./components/chat-activity-projection.ts";
import type { ActivityOperationProps } from "./components/chat-message-bubble-options.ts";
import { prepareGroupedMessage } from "./components/chat-message-bubble-presentation.ts";

const loadToolArtwork = lazyModule(() => import("./chat-tool-icon-artwork.ts"));

type PluginToolIcon = { url: string; branding?: boolean; onError: () => void };
type ActivitySegment = ReturnType<typeof segmentActivityGroup>[number];
type ToolMessage = ReturnType<typeof prepareGroupedMessage>;
type IconTarget = string | ActivityOperationProps | ActivitySegment | ToolMessage;
export type PluginToolIcons = Pick<ReadonlyMap<string, PluginToolIcon>, "get"> & {
  open?(target: IconTarget, childrenOnly?: boolean): void;
};

export function artworkNames(target: IconTarget, childrenOnly = false): string[] {
  if (typeof target === "string") {
    return [target];
  }
  const names: string[] = [];
  if ("group" in target) {
    const { group, options, contexts } = target;
    const rows = childrenOnly ? [...group.children] : [group];
    const peers = options.subagents?.subagentSessions;
    for (const { card, children } of rows) {
      if (!showsAvatar(resolveSessionLaunchPresentation(card, undefined, peers))) {
        names.push(unwrapToolCallForDisplay(card).name);
      }
      if (children.length && options.isToolExpanded?.(contexts.get(card)!.disclosureId, card)) {
        rows.push(...children);
      }
    }
    return names;
  }
  if ("toolCards" in target) {
    return target.toolCards.flatMap((card) => {
      const op = target.toolRenderOptions.toolCardOverrides?.get(card);
      return op === null ? [] : artworkNames(op ?? unwrapToolCallForDisplay(card).name);
    });
  }
  const { options } = target.context;
  return target.entries.flatMap(({ key, operation, activity, message }) => {
    if (operation) {
      return artworkNames(operation);
    }
    if (activity) {
      return activity.kind === "status" || activity.compaction ? [] : activity.name || [];
    }
    const { group, overrides } = message;
    const rendered = prepareChatMessageRender(group.messages[0]!.message);
    const opts = { ...options, isStreaming: group.isStreaming, toolCardOverrides: overrides };
    const row = prepareGroupedMessage(rendered, key, opts);
    if (row.onlyToolCards || (row.toolMessageExpanded && !row.expandsSingleToolCard)) {
      return artworkNames(row);
    }
    return row.singleToolCard ? unwrapToolCallForDisplay(row.singleToolCard).name : [];
  });
}

type ToolIconSource = {
  context: Pick<ApplicationContext, "resourceBasePath"> & {
    gateway: Pick<ApplicationContext["gateway"], "snapshot" | "connection" | "connectionRevision">;
  };
  session: { sessionKey: string; agentId?: string } | undefined;
};

export function createChatToolIcons(readSource: () => ToolIconSource, isPresented = () => true) {
  const readBinding = () => {
    const { context, session } = readSource();
    const { snapshot } = context.gateway;
    const { client, hello } = snapshot;
    const generation = snapshot.pluginCapabilities?.generation;
    return client &&
      session &&
      !snapshot.accessLost &&
      !client.offlineRecoveryRetired &&
      canCallGatewayMethod(snapshot, "plugins.list", "operator.read") &&
      canCallGatewayMethod(snapshot, "tools.effective", "operator.read")
      ? { client, session, hello, generation, scope: gatewayPresentationScope(context.gateway) }
      : null;
  };
  type Binding = ReturnType<typeof readBinding>;
  const sameBinding = (a: Binding, b: Binding) =>
    a?.client === b?.client &&
    a?.scope === b?.scope &&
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
          refresh();
        });
    }

    return {
      pause: () =>
        loader?.reconcileKeys(new Set([...artwork.keys()].filter((id) => !loader?.isLoading(id)))),
      get(name: string, mode?: "cached" | "open") {
        const keys = toolKeys();
        const images = urls();
        const cached = mode === "cached";
        const admitted = requested.has(name);
        if (!isCurrent() || !isPresented() || (cached && !admitted)) {
          return undefined;
        }
        requested.add(name);
        const opening = mode === "open";
        const missed = opening && loader ? keys.get(name)?.filter(loader.isUnavailable) : null;
        missed?.forEach((key) => loader?.invalidate(key));
        const retry = opening && !owner.loading;
        const revalidate = opening && loader && owner.generation === undefined;
        if (revalidate || (!cached && !keys.has(name) && (retry || !known.has(name)))) {
          if (revalidate) {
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
    const current = icons();
    if (current && isPresented()) {
      onCleanup(current.pause);
    }
    return current;
  });
  return { get: (name: string, mode?: "open" | "cached") => active()?.get(name, mode) };
}
