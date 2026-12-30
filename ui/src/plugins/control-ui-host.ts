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
import type { ApplicationContext } from "../app/context.ts";
import { isNativeMobileHost } from "../app/native-web-chrome.ts";
import { hasOperatorReadAccess, readGatewayOperatorAccess } from "../app/operator-access.ts";
import {
  PLUGIN_PANEL_TOGGLE_EVENT,
  type PluginPanelToggleDetail,
} from "../components/panel-toggle-contract.ts";
import { rememberSessionPanelToggle } from "../components/session-panel-toggle-buffer.ts";
import { i18n } from "../i18n/index.ts";
import { redactToolDetail } from "../lib/browser-redact.ts";
import {
  findUiSessionRow,
  openPreferredApplicationSession,
  resolveSessionNavigationAgentId,
} from "../lib/sessions/route-navigation.ts";
import {
  isUiGlobalSessionKey,
  normalizeSessionKeyForUiComparison,
  parseAgentSessionKey,
} from "../lib/sessions/session-key.ts";
import { showToast } from "../lib/toast.ts";
import type { ControlUiContributions } from "./control-ui-capability.ts";
import { createControlUiComponents } from "./control-ui-components.ts";
import { createPluginRecoveryStorage } from "./control-ui-recovery-storage.ts";
import type { ControlUiPluginOwner, ControlUiPluginRuntime } from "./control-ui-runtime.ts";
import { pluginPageLocation } from "./page-location.ts";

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
  const call = async <T>(operation: (context: ApplicationContext) => Promise<T>) => {
    const result = await operation(current());
    current();
    return result;
  };
  const pageLocation = (
    target: ControlUiPageTarget,
    options?: Pick<ControlUiPageNavigationOptions, "preserveSearch">,
  ) => {
    const context = current();
    return pluginPageLocation(
      context.gateway.snapshot.hello?.controlUiTabs,
      owner.descriptor.pluginId,
      target,
      context.basePath,
      options?.preserveSearch ? window.location.search : "",
    );
  };
  const dock = getContext().assistantDock;
  let rosterSource: readonly ControlUiSession[] | undefined;
  let rosterSnapshot: readonly ControlUiSession[] = Object.freeze([]);
  let dockCloseRetained = false;
  const host: ControlUiHost = {
    apiVersion: 1,
    pluginId: owner.descriptor.pluginId,
    signal: owner.abort.signal,
    get basePath() {
      return current().basePath;
    },
    get locale() {
      return i18n.getLocale();
    },
    redact: redactToolDetail,
    components: createControlUiComponents({
      current,
      signal: owner.abort.signal,
      onError: (error) => runtime.reportError(owner.descriptor.pluginId, error),
    }),
    get connection() {
      const snapshot = current().gateway.snapshot;
      const access = readGatewayOperatorAccess(snapshot);
      return {
        connected: snapshot.phase === "connected",
        canRead: hasOperatorReadAccess(snapshot.hello?.auth ?? null),
        canWrite: access.canWrite,
        canGrant: access.canGrantApprovals,
        canAdmin: access.canAdmin,
        assistantAgentId: snapshot.assistantAgentId,
      };
    },
    get recoveryStorage() {
      return createPluginRecoveryStorage(
        current().gateway,
        owner.client,
        owner.descriptor.pluginId,
        () => {
          current();
        },
      );
    },
    request: (method, params = {}) => call(() => owner.client.request(method, params)),
    onEvent(event, listener) {
      return retain(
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
        if (runtime.isCurrent(owner)) {
          listener();
        }
      };
      const stops = [
        context.gateway,
        context.sessions,
        context.agents,
        context.agentSelection,
        context.theme,
        i18n,
        ...(dock ? [dock] : []),
      ].map((source) => source.subscribe(notify));
      owner.subscribers = (owner.subscribers ?? 0) + 1;
      let subscribed = true;
      return retain(() => {
        if (subscribed) {
          subscribed = false;
          owner.subscribers! -= 1;
        }
        stops.forEach((stop) => stop());
      });
    },
    sessions: {
      get rows() {
        const rows = current().sessions.state.result?.sessions;
        if (rows !== rosterSource) {
          const snapshot = structuredClone(rows ?? []);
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
        return current().gateway.snapshot.sessionKey;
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
        let disposed = false;
        const observer = current().sessions.observeList(
          {
            ...options,
            archivedFilter: archived === "all" ? "all" : archived ? "archived" : "active",
          },
          ({ result, loading, error }) => {
            if (disposed || !runtime.isCurrent(owner)) {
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
        const dispose = retain(() => {
          disposed = true;
          observer.dispose();
        });
        const refresh = () => call(() => observer.refresh());
        void refresh().catch((error: unknown) => {
          if (!disposed && runtime.isCurrent(owner)) {
            runtime.reportError(owner.descriptor.pluginId, error);
          }
        });
        return { refresh, dispose };
      },
      open({ sessionKey, agentId }) {
        const context = current();
        if (isNativeMobileHost() && !context.routeOutlet && host.dock) {
          const row = findUiSessionRow(context, sessionKey, agentId);
          const target = resolveSessionNavigationAgentId(
            context,
            agentId ?? parseAgentSessionKey(sessionKey)?.agentId,
          );
          host.dock.openSession({
            sessionKey,
            agentId: target,
            label: row?.label || row?.displayName || target,
          });
          return;
        }
        openPreferredApplicationSession(context, sessionKey, agentId);
      },
      create: (params) =>
        call((context) => context.sessions.create(params, { signal: owner.abort.signal })),
      patch: ({ sessionKey, agentId }, patch) =>
        call(async (context) => {
          const result = await context.sessions.patch(sessionKey, patch, {
            agentId,
            ownsModelOverride: () => false,
            deferListRefresh: true,
          });
          if (!result) {
            throw new Error("The session update did not complete. Try again.");
          }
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
        return structuredClone(current().agents.state.agentsList?.agents ?? []);
      },
      get selectedId() {
        return current().agentSelection.state.selectedId;
      },
      get defaultId() {
        return current().agents.state.agentsList?.defaultId ?? null;
      },
      get scopeId() {
        return current().agentSelection.state.scopeId;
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
            return current().assistantDock.openSessionKey;
          },
        }
      : undefined,
    navigation: {
      openPage(target, options) {
        const location = pageLocation(target, options);
        const context = current();
        if (owner.activation && options?.replace) {
          const page = owner.contributions.pages.get(target.id);
          if (page) {
            owner.activation.landing = { ...location, signal: page.signal };
          }
          return;
        }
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
      showToast({ message, severity, placement, signal }) {
        current();
        showToast({
          message,
          severity,
          placement: placement === "background" ? "top-right" : "top-center",
          signal: signal ? AbortSignal.any([owner.abort.signal, signal]) : owner.abort.signal,
        });
      },
      invalidate: () => {
        if (!runtime.isCurrent(owner)) {
          throw new Error("This plugin UI activation has ended.");
        }
        runtime.publish();
      },
      registerPage: (value) => registerContribution(runtime, owner, "pages", value),
      registerNavigation: (value) => registerContribution(runtime, owner, "navigation", value),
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
        return current().navigation.snapshot.sidebarEntries.includes(
          serializeSidebarEntry({ type: "plugin", key: `${owner.descriptor.pluginId}/${id}` }),
        );
      },
      registerPanel: (value) => registerContribution(runtime, owner, "panels", value),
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
      registerAction: (value) => registerContribution(runtime, owner, "actions", value),
      registerAccessory: (value) => registerContribution(runtime, owner, "accessories", value),
      registerWidget: (value) => registerContribution(runtime, owner, "widgets", value),
      registerInlineView: (value) => {
        if (!isPluginInlineViewVersion(value.version)) {
          throw new Error("Inline view version must be an integer from 1 to 65535.");
        }
        return registerContribution(
          runtime,
          owner,
          "inlineViews",
          value,
          value.id + "@" + value.version,
        );
      },
      registerNoticeView: (value) => {
        if (!isPluginInlineViewVersion(value.version)) {
          throw new Error("Invalid plugin notice view version.");
        }
        return registerContribution(
          runtime,
          owner,
          "noticeViews",
          value,
          value.id + "@" + value.version,
        );
      },
      registerFilePreviewRenderer({ id, extensions, mount }) {
        if (
          !Array.isArray(extensions) ||
          !extensions.length ||
          !extensions.every(
            (ext) => typeof ext === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(ext),
          ) ||
          typeof mount !== "function"
        ) {
          throw new Error("File previews require a mount function and extensions without dots.");
        }
        return registerContribution(runtime, owner, "filePreviewRenderers", {
          id,
          extensions: extensions.map((extension) => extension.toLowerCase()),
          mount: (container, { props, signal, reportError }) => ({
            dispose: mount(container, { ...props, signal, reportError }),
          }),
        });
      },
      registerReplacement: (value) => registerContribution(runtime, owner, "replacements", value),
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
            owner.abort.signal,
          );
        }
      },
    },
  };
  return host;
}

const CONTRIBUTION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const UI_CAPABILITY_BY_CONTRIBUTION = {
  pages: "page",
  navigation: "navigation",
  panels: "panel",
  actions: "action",
  accessories: "accessory",
  widgets: "widget",
  inlineViews: "inline",
  noticeViews: "inline",
  filePreviewRenderers: "inline",
  replacements: "replacement",
} as const satisfies Record<
  keyof ControlUiContributions,
  import("../../../packages/gateway-protocol/src/plugin-ui-capabilities.ts").PluginUiCapability
>;

function capabilityWarnings(owner: Omit<ControlUiPluginOwner, "host">) {
  // SAFETY: the canonical mapping satisfies exactly the contribution registry keys.
  return (Object.keys(UI_CAPABILITY_BY_CONTRIBUTION) as (keyof ControlUiContributions)[])
    .filter(
      (kind) =>
        owner.contributions[kind].size > 0 &&
        owner.descriptor.uiCapabilities &&
        !owner.descriptor.uiCapabilities.includes(UI_CAPABILITY_BY_CONTRIBUTION[kind]),
    )
    .map((kind) => ({
      pluginId: owner.descriptor.pluginId,
      message: `Registered UI capability "${UI_CAPABILITY_BY_CONTRIBUTION[kind]}" is missing from uiCapabilities in openclaw.plugin.json.`,
    }));
}

const openPanelReference: NonNullable<ControlUiPluginRuntime["openPanelReference"]> = function (
  this: ControlUiPluginRuntime,
  event,
  { page, detail },
  sessionKey,
  agentId,
) {
  const target = event.currentTarget;
  if (target.closest("details[open], [data-dashboard-dock]")) {
    return;
  }
  if (!sessionKey || !detail || !page.startsWith("panel:")) {
    return;
  }
  if (isUiGlobalSessionKey(sessionKey) && (!agentId || target.closest("openclaw-home-session"))) {
    return;
  }
  const panel = this.registrations("panels").find(
    (entry) => `panel:${JSON.stringify([entry.key, detail]).length}:${entry.key}` === page,
  );
  if (!panel || panel.signal.aborted) {
    return;
  }
  try {
    const handled: unknown = panel.value.openReference?.({
      sessionKey,
      agentId,
      detail,
    });
    if (handled === true) {
      event.preventDefault();
    } else if (handled) {
      void Promise.resolve(handled).catch((error: unknown) =>
        this.reportError(panel.pluginId, error),
      );
    }
  } catch (error) {
    this.reportError(panel.pluginId, error);
  }
};

function registerContribution<K extends keyof ControlUiContributions>(
  runtime: ControlUiPluginRuntime,
  owner: Omit<ControlUiPluginOwner, "host">,
  kind: K,
  value: ControlUiContributions[K],
  registrationId = value.id,
): ControlUiDisposer {
  if (!runtime.isCurrent(owner)) {
    throw new Error("This plugin UI activation has ended.");
  }
  runtime.capabilityWarnings ??= capabilityWarnings;
  if (kind === "panels") {
    runtime.openPanelReference ??= openPanelReference;
  }
  const entries = owner.contributions[kind];
  const id = registrationId;
  if (!CONTRIBUTION_ID.test(value.id) || entries.has(id)) {
    throw new Error(`Invalid or duplicate plugin UI contribution: ${id}`);
  }
  const abort = new AbortController();
  const entry = { value, signal: AbortSignal.any([owner.abort.signal, abort.signal]) };
  entries.set(id, entry);
  const dispose = () => {
    if (!owner.disposers.delete(dispose)) {
      return;
    }
    entries.delete(id);
    if (runtime.landing?.page === entry.signal) {
      const next = runtime.owners.get(owner.descriptor.pluginId)?.contributions.pages.get(id);
      if (next) {
        runtime.landing.page = next.signal;
      } else {
        runtime.landing.failure.abort();
      }
    }
    if (kind === "replacements") {
      for (const [surface, selectedId] of owner.selections) {
        if (selectedId === id) {
          owner.selections.delete(surface);
        }
      }
      runtime.clearSelections(entry.signal);
    }
    abort.abort();
    runtime.publish();
  };
  owner.disposers.add(dispose);
  runtime.publish();
  return dispose;
}
