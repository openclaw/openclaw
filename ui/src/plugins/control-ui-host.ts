import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ControlUiDisposer,
  ControlUiHost,
  ControlUiPageNavigationOptions,
  ControlUiPageTarget,
  ControlUiSession,
} from "../../../src/plugin-sdk/control-ui.js";
import { isPluginInlineViewVersion } from "../../../src/shared/plugin-inline-view.js";
import { serializeSidebarEntry } from "../app-navigation.ts";
import { isRouteId, pathForRoute, pluginTabLocation } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import { hasOperatorReadAccess, readGatewayOperatorAccess } from "../app/operator-access.ts";
import {
  PLUGIN_PANEL_TOGGLE_EVENT,
  type PluginPanelToggleDetail,
} from "../components/panel-toggle-contract.ts";
import { rememberSessionPanelToggle } from "../components/session-panel-toggle-buffer.ts";
import { i18n } from "../i18n/index.ts";
import { redactToolDetail } from "../lib/browser-redact.ts";
import { listen } from "../lib/reactive/listener.ts";
import { openPreferredApplicationSession } from "../lib/sessions/route-navigation.ts";
import {
  normalizeSessionKeyForUiComparison,
  parseAgentSessionKey,
} from "../lib/sessions/session-key.ts";
import { createControlUiComponents } from "./control-ui-components.ts";
import { createPluginRecoveryStorage } from "./control-ui-recovery-storage.ts";
import type { ControlUiPluginOwner, ControlUiPluginRuntime } from "./control-ui-runtime.ts";

export function createControlUiPluginHost(
  getContext: () => ApplicationContext,
  runtime: ControlUiPluginRuntime,
  owner: Omit<ControlUiPluginOwner, "host">,
): ControlUiHost {
  const current = () => {
    if (!runtime.isCurrent(owner)) {
      throw new Error("This plugin UI activation has ended. Use the current activation.");
    }
    return getContext();
  };
  // A suspended view can render its last snapshot, not read new data from an unverified socket.
  const retained = <T>(initial: T, read: (context: ApplicationContext) => T) => {
    let value = initial;
    return () => {
      if (runtime.isCurrent(owner)) {
        value = read(getContext());
      } else {
        owner.abort.signal.throwIfAborted();
      }
      return value;
    };
  };
  const presentation = () => (owner.abort.signal.aborted ? current() : getContext());
  const retain = (dispose: ControlUiDisposer) => {
    if (!runtime.isCurrent(owner)) {
      dispose();
      current();
    }
    owner.disposers.add(dispose);
    return () => {
      owner.disposers.delete(dispose);
      dispose();
    };
  };
  // Event subscriptions (including message-body interest) and data-backed host components
  // release transport work on close and only reacquire it after catalog verification.
  const bindTransport = (attach: () => ControlUiDisposer) => {
    let stop = () => {};
    const dispose = () => {
      if (owner.disposers.delete(dispose)) {
        stop();
      }
    };
    owner.disposers.add(dispose);
    const bind = () => {
      const signal = owner.transport;
      if (signal.aborted || owner.abort.signal.aborted) {
        return;
      }
      stop();
      const release = attach();
      if (!owner.disposers.has(dispose)) {
        release();
        return;
      }
      const pause = () => {
        stop = runtime.subscribe(bind);
        release();
      };
      if (signal.aborted) {
        pause();
      } else {
        const unlisten = listen(signal, "abort", pause, { once: true });
        stop = () => {
          unlisten();
          release();
        };
      }
    };
    if (owner.transport.aborted) {
      stop = runtime.subscribe(bind);
    } else {
      bind();
    }
    return dispose;
  };
  const call = async <T>(
    operation: (context: ApplicationContext, transport: AbortSignal) => Promise<T>,
  ) => {
    const transport = owner.transport;
    const result = await operation(current(), transport);
    transport.throwIfAborted();
    current();
    return result;
  };
  const pageLocation = (
    target: ControlUiPageTarget,
    options?: Pick<ControlUiPageNavigationOptions, "preserveSearch">,
  ) => {
    const context = presentation();
    const tab = context.gateway.snapshot.hello?.controlUiTabs?.find(
      (candidate) => candidate.pluginId === owner.descriptor.pluginId && candidate.id === target.id,
    );
    const route = tab?.placement?.startsWith("route:")
      ? tab.placement.slice("route:".length)
      : null;
    const nativeRoute = route && isRouteId(route) ? route : null;
    const tabLocation = pluginTabLocation(
      tab ?? { pluginId: owner.descriptor.pluginId, id: target.id },
      context.basePath,
    );
    const path = nativeRoute ? pathForRoute(nativeRoute, context.basePath) : tabLocation.pathname;
    const suffix = nativeRoute ? target.path?.map(encodeURIComponent).join("/") : undefined;
    const search = new URLSearchParams(options?.preserveSearch ? window.location.search : "");
    if (!nativeRoute) {
      search.delete("plugin");
      search.delete("id");
      for (const [key, value] of new URLSearchParams(tabLocation.search)) {
        search.set(key, value);
      }
    }
    for (const [key, value] of Object.entries(target.params ?? {})) {
      if (value === null) {
        search.delete(`p.${key}`);
      } else {
        search.set(`p.${key}`, value);
      }
    }
    return {
      route: nativeRoute ?? ("plugin" as const),
      pathname: suffix ? `${path}/${suffix}` : path,
      search: search.size ? `?${search}` : "",
    };
  };
  const dock = getContext().assistantDock;
  let rosterSource: readonly ControlUiSession[] | undefined;
  let rosterSnapshot: readonly ControlUiSession[] = Object.freeze([]);
  const agentRows = retained<ControlUiHost["agents"]["rows"]>([], (context) =>
    structuredClone(context.agents.state.agentsList?.agents ?? []),
  );
  const selectedAgent = retained(null, (context) => context.agentSelection.state.selectedId);
  const defaultAgent = retained(
    null,
    (context) => context.agents.state.agentsList?.defaultId ?? null,
  );
  const agentScope = retained(null, (context) => context.agentSelection.state.scopeId);
  const selectedSession = retained("", (context) => context.gateway.snapshot.sessionKey);
  const dockedSession = retained(null, (context) => context.assistantDock.openSessionKey);
  // Only an activation that actually docked a conversation owns a close-on-dispose.
  let dockCloseRetained = false;
  return {
    apiVersion: 1,
    pluginId: owner.descriptor.pluginId,
    signal: owner.abort.signal,
    get basePath() {
      return presentation().basePath;
    },
    get locale() {
      return i18n.getLocale();
    },
    redact: redactToolDetail,
    components: createControlUiComponents({
      current: presentation,
      bindTransport,
      signal: owner.abort.signal,
      onError: (error) => runtime.reportError(owner.descriptor.pluginId, error),
    }),
    get connection() {
      owner.abort.signal.throwIfAborted();
      const snapshot = getContext().gateway.snapshot;
      const connected = runtime.isCurrent(owner) && snapshot.phase === "connected";
      const access = readGatewayOperatorAccess(snapshot);
      return {
        connected,
        canRead: connected && hasOperatorReadAccess(snapshot.hello?.auth ?? null),
        canWrite: connected && access.canWrite,
        canGrant: connected && access.canGrantApprovals,
        canAdmin: connected && access.canAdmin,
        assistantAgentId: connected ? snapshot.assistantAgentId : null,
      };
    },
    get recoveryStorage() {
      const transport = owner.transport;
      if (transport.aborted) {
        return null;
      }
      return createPluginRecoveryStorage(
        current().gateway,
        owner.client,
        owner.descriptor.pluginId,
        () => {
          transport.throwIfAborted();
          current();
        },
      );
    },
    request: (method, params = {}) => call(() => owner.client.request(method, params)),
    onEvent(event, listener) {
      current();
      return bindTransport(() =>
        current().gateway.subscribeEvents(
          (frame) => {
            if (
              runtime.isCurrent(owner) &&
              frame.event === event &&
              (event !== "session.message" || asOptionalRecord(frame.payload)?.message != null)
            ) {
              listener(frame.payload);
            }
          },
          { includeMessageBodies: event === "session.message" },
        ),
      );
    },
    subscribe(listener) {
      const context = current();
      const notify = () => {
        if (!owner.abort.signal.aborted) {
          listener();
        }
      };
      // The public SDK subscription delivers each owner publication within its activation.
      const stops = [
        context.gateway,
        context.sessions,
        context.agents,
        context.agentSelection,
        context.theme,
        i18n,
        ...(dock ? [dock] : []),
      ].map((source) => source.subscribe(notify));
      let transport = owner.transport;
      stops.push(
        runtime.subscribe(() => {
          if (owner.transport !== transport) {
            transport = owner.transport;
            notify();
          }
        }),
      );
      return retain(() => stops.forEach((stop) => stop()));
    },
    sessions: {
      get rows() {
        owner.abort.signal.throwIfAborted();
        if (!runtime.isCurrent(owner)) {
          return rosterSnapshot;
        }
        const rows = getContext().sessions.state.result?.sessions;
        if (rows !== rosterSource) {
          const snapshot = structuredClone(rows ?? []);
          // The cloned rows are plain RPC data. Freeze them before sharing the snapshot.
          const pending: object[] = [snapshot];
          while (pending.length) {
            const value = Object.freeze(pending.pop()!);
            for (const child of Object.values(value)) {
              if (child && typeof child === "object" && !Object.isFrozen(child)) {
                pending.push(child);
              }
            }
          }
          rosterSource = rows;
          rosterSnapshot = snapshot;
        }
        return rosterSnapshot;
      },
      get selectedKey() {
        return selectedSession();
      },
      normalizeKey: normalizeSessionKeyForUiComparison,
      refresh: () =>
        call(async (context) => {
          if ((await context.sessions.refreshReplacement()) === null) {
            throw new Error("The session refresh did not complete. Try again.");
          }
        }),
      observe(query, listener) {
        const { archived, ...options } = query;
        current();
        let observer: ReturnType<ApplicationContext["sessions"]["observeList"]> | undefined;
        const refresh = () =>
          call(() => {
            if (!observer) {
              throw new Error("This session query has ended.");
            }
            return observer.refresh();
          });
        const dispose = bindTransport(() => {
          const transport = owner.transport;
          const observed = current().sessions.observeList(
            {
              ...options,
              archivedFilter: archived === "all" ? "all" : archived ? "archived" : "active",
            },
            ({ result, loading, error }) => {
              if (transport.aborted || !runtime.isCurrent(owner)) {
                return;
              }
              try {
                listener({
                  loading,
                  error,
                  result: result
                    ? {
                        sessions: structuredClone(result.sessions),
                        hasMore: result.hasMore,
                        nextOffset: result.nextOffset,
                        totalCount: result.totalCount,
                      }
                    : null,
                });
              } catch (listenerError) {
                runtime.reportError(owner.descriptor.pluginId, listenerError);
              }
            },
          );
          observer = observed;
          void refresh().catch((error: unknown) => {
            if (observer === observed && !transport.aborted && runtime.isCurrent(owner)) {
              runtime.reportError(owner.descriptor.pluginId, error);
            }
          });
          return () => {
            observer = undefined;
            observed.dispose();
          };
        });
        return { refresh, dispose };
      },
      open({ sessionKey, agentId }) {
        openPreferredApplicationSession(current(), sessionKey, agentId);
      },
      create: (params) =>
        call((context, transport) =>
          context.sessions.create(params, {
            signal: AbortSignal.any([owner.abort.signal, transport]),
          }),
        ),
      patch: ({ sessionKey, agentId }, patch) =>
        call(async (context, transport) => {
          // A plugin query may target another global owner. Its mutation does not
          // own the primary roster's optimistic model or remembered list scope.
          const result = await context.sessions.patch(sessionKey, patch, {
            agentId,
            ownsModelOverride: () => false,
            deferListRefresh: true,
          });
          if (!result) {
            throw new Error("The session update did not complete. Try again.");
          }
          transport.throwIfAborted();
          current();
          if ((await context.sessions.refreshReplacement()) === null) {
            throw new Error(
              "The session was updated, but the session list could not be refreshed. Refresh the list to see the change.",
            );
          }
        }),
    },
    agents: {
      get rows() {
        return agentRows();
      },
      get selectedId() {
        return selectedAgent();
      },
      get defaultId() {
        return defaultAgent();
      },
      get scopeId() {
        return agentScope();
      },
      select(agentId) {
        current().agentSelection.set(agentId);
      },
      setScope(agentId) {
        current().agentSelection.setScope(agentId);
      },
      refresh: () =>
        call(async (context) => {
          if ((await context.agents.refreshList()) === null) {
            throw new Error("The agent refresh did not complete. Try again.");
          }
        }),
    },
    dock: dock
      ? {
          openSession(params) {
            current().assistantDock.openSession(params, owner.abort);
            if (!dockCloseRetained) {
              dockCloseRetained = true;
              retain(() => dock.close(owner.abort));
            }
          },
          close() {
            current().assistantDock.close();
          },
          get openSessionKey() {
            return dockedSession();
          },
        }
      : undefined,
    navigation: {
      openPage(target, options) {
        const location = pageLocation(target, options);
        const context = current();
        if (options?.replace) {
          context.replace(location.route, location);
        } else {
          context.navigate(location.route, location);
        }
      },
      pageHref(target, options) {
        const location = pageLocation(target, options);
        return `${location.pathname}${location.search}`;
      },
    },
    ui: {
      invalidate: () => runtime.invalidate(owner),
      registerPage: (value) => runtime.register(owner, "pages", value),
      registerNavigation: (value) => runtime.register(owner, "navigation", value),
      pinNavigation(id) {
        const context = current();
        if (!owner.contributions.navigation.has(id)) {
          return;
        }
        const entry = serializeSidebarEntry({
          type: "plugin",
          key: `${owner.descriptor.pluginId}/${id}`,
        });
        const entries = context.navigation.snapshot.sidebarEntries;
        if (!entries.includes(entry)) {
          context.navigation.update({ sidebarEntries: [...entries, entry] });
        }
      },
      unpinNavigation(id) {
        const context = current();
        const entry = serializeSidebarEntry({
          type: "plugin",
          key: `${owner.descriptor.pluginId}/${id}`,
        });
        const entries = context.navigation.snapshot.sidebarEntries;
        if (entries.includes(entry)) {
          context.navigation.update({ sidebarEntries: entries.filter((value) => value !== entry) });
        }
      },
      isNavigationPinned(id) {
        return presentation().navigation.snapshot.sidebarEntries.includes(
          serializeSidebarEntry({ type: "plugin", key: `${owner.descriptor.pluginId}/${id}` }),
        );
      },
      registerPanel: (value) => runtime.register(owner, "panels", value),
      openPanel(id, session) {
        const context = current();
        if (!owner.contributions.panels.has(id)) {
          throw new Error("A plugin can open only its own registered panel.");
        }
        const sessionKey = session?.sessionKey ?? context.gateway.snapshot.sessionKey;
        if (!sessionKey) {
          throw new Error("Select a session before opening a plugin panel.");
        }
        const detail: PluginPanelToggleDetail = {
          pluginId: owner.descriptor.pluginId,
          panelId: id,
          sessionKey,
          agentId:
            session?.agentId ??
            parseAgentSessionKey(sessionKey)?.agentId ??
            context.agentSelection.state.selectedId ??
            undefined,
          open: true,
        };
        const event = new CustomEvent(PLUGIN_PANEL_TOGGLE_EVENT, { detail });
        rememberSessionPanelToggle(`plugin:${detail.pluginId}/${id}`, event);
        openPreferredApplicationSession(context, sessionKey, session?.agentId);
        window.dispatchEvent(event);
      },
      registerAction: (value) => runtime.register(owner, "actions", value),
      registerAccessory: (value) => runtime.register(owner, "accessories", value),
      registerWidget: (value) => runtime.register(owner, "widgets", value),
      registerInlineView: (value) => {
        if (!isPluginInlineViewVersion(value.version)) {
          throw new Error("Inline view version must be an integer from 1 to 65535.");
        }
        return runtime.register(owner, "inlineViews", value, value.id + "@" + value.version);
      },
      registerNoticeView: (value) => {
        if (!isPluginInlineViewVersion(value.version)) {
          throw new Error("Invalid plugin notice view version.");
        }
        return runtime.register(owner, "noticeViews", value, value.id + "@" + value.version);
      },
      registerReplacement: (value) => runtime.register(owner, "replacements", value),
      selectReplacement(surface, id) {
        current();
        if (id !== null && owner.contributions.replacements.get(id)?.value.surface !== surface) {
          throw new Error("A plugin can select only its own registered UI replacement.");
        }
        owner.selections.set(surface, id);
        if (
          runtime
            .registrations("replacements")
            .some((entry) => entry.host.signal === owner.abort.signal)
        ) {
          runtime.selectReplacement(
            surface,
            id === null ? null : `${owner.descriptor.pluginId}/${id}`,
          );
        }
      },
    },
  };
}
