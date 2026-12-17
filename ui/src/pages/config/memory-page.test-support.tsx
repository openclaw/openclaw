import { createSignal } from "solid-js";
import { vi } from "vitest";
import type {
  ControlUiSettingsContext,
  ControlUiSettingsSnapshot,
} from "../../../../src/plugin-sdk/control-ui-settings.js";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import type {
  ApplicationContext,
  ApplicationGatewaySnapshot,
  ApplicationNavigationOptions,
} from "../../app/context.ts";
import { createGatewayConnectionLifecycle } from "../../lib/gateway-connection-lifecycle.ts";
import { setPluginEnabled, type PluginCatalogItem } from "../../lib/plugins/index.ts";
import { createApplicationGatewaySnapshot } from "../../test-helpers/application-context-fixtures.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  createApplicationGateway,
  createSolidApplicationContextProvider,
} from "../../test-helpers/solid-application-context.tsx";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createConfigPage } from "./config-page-state.ts";
import { completeConfigContext } from "./config-page.test-support.ts";
import { MemorySettingsPage, type MemorySettingsPageProps } from "./memory-page.tsx";
import { configRouteData, type ConfigRouteData } from "./route-data.ts";

const pageMounts = new WeakMap<HTMLElement, () => () => void>();

export function mountMemoryPage(element: HTMLElement) {
  document.body.append(element);
  const mount = pageMounts.get(element);
  if (!mount) {
    throw new Error("Missing Memory page fixture");
  }
  const dispose = mount();
  const remove = element.remove.bind(element);
  element.remove = () => {
    dispose();
    remove();
  };
  pageMounts.delete(element);
  flush();
}

export function memoryRoute(url: string): ConfigRouteData {
  const parsed = new URL(url, "https://control.test");
  return configRouteData({ pathname: parsed.pathname, search: parsed.search, hash: parsed.hash });
}

export function memoryTabRoute(tab: "overview" | "memories" | "dreams" | "settings") {
  return memoryRoute(`/settings/memory${tab === "overview" ? "" : `/${tab}`}`);
}

export function createMemoryTestEngine(id: string, enabled: boolean, name = id): PluginCatalogItem {
  return {
    id,
    name,
    installed: true,
    enabled,
    state: enabled ? "enabled" : "disabled",
    kind: ["memory"],
  };
}

export function createMemoryTestAddon(id: string, enabled: boolean): PluginCatalogItem {
  return {
    id,
    name: id,
    installed: true,
    enabled,
    state: enabled ? "enabled" : "disabled",
  };
}

export function createMemoryTestMutationResult(
  pluginId: string,
  enabled: boolean,
  warnings: string[] = [],
  generation = 1,
): Awaited<ReturnType<typeof setPluginEnabled>> {
  return {
    ok: true,
    plugin: createMemoryTestAddon(pluginId, enabled),
    restartRequired: false,
    runtime: { operationId: `${pluginId}-${generation}`, generation, pluginIds: [pluginId] },
    warnings,
  };
}

export function createMemoryPage(params: {
  configObject: Record<string, unknown>;
  bootstrapConfig?: Record<string, unknown>;
  listCatalog?: (
    call: number,
  ) => Promise<{ plugins: readonly PluginCatalogItem[]; mutationAllowed?: boolean }>;
  catalog?: readonly PluginCatalogItem[];
  mutationAllowed?: boolean;
  patchForm?: (path: Array<string | number>, value: unknown) => void;
  waitForPendingWrites?: () => Promise<void>;
  setEnabled?: (pluginId: string, enabled: boolean) => Promise<unknown>;
  refresh?: () => Promise<void>;
  navigate?: (routeId: string, options?: ApplicationNavigationOptions) => void;
  replace?: (routeId: string, options?: ApplicationNavigationOptions) => void;
  routeData?: ConfigRouteData;
  basePath?: string;
  agents?: Array<{ id: string; name?: string }>;
  selectedAgentId?: string;
  settingsRequest?: (method: string, payload?: unknown) => Promise<unknown>;
  processInfo?: (call: number) => Promise<{ processInstanceId?: string }>;
  scopes?: string[];
  methods?: string[];
  lookupSchemaPath?: (call: number) => Promise<unknown>;
}) {
  const settingsViews: Array<{
    context: ControlUiSettingsContext;
    snapshot: ControlUiSettingsSnapshot;
  }> = [];
  let listCalls = 0;
  let schemaLookups = 0;
  let systemInfoCalls = 0;
  const request = vi.fn((method: string, payload?: unknown) => {
    if (method === "plugins.list") {
      const result: Promise<{
        plugins: readonly PluginCatalogItem[];
        mutationAllowed?: boolean;
      }> = params.listCatalog
        ? params.listCatalog(listCalls++)
        : Promise.resolve({ plugins: params.catalog ?? [] });
      return result.then((catalog) => ({
        ...catalog,
        diagnostics: [],
        mutationAllowed: catalog.mutationAllowed ?? params.mutationAllowed ?? true,
      }));
    }
    if (method === "system.info" && params.processInfo) {
      return params.processInfo(systemInfoCalls++);
    }
    return params.settingsRequest?.(method, payload) ?? Promise.resolve({});
  });
  vi.mocked(setPluginEnabled).mockImplementation(
    (_client, pluginId, enabled) =>
      (params.setEnabled
        ? params.setEnabled(pluginId, enabled)
        : Promise.resolve(createMemoryTestMutationResult(pluginId, enabled))) as ReturnType<
        typeof setPluginEnabled
      >,
  );
  const runtimeListeners = new Set<() => void>();
  const gatewayHarness = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: createTestGatewayClient(request),
      phase: "connected",
      pluginCapabilities: null,
      sessionKey: "main",
      hello: {
        ...gatewayHelloForMethods(
          [...(params.processInfo ? ["system.info"] : []), ...(params.methods ?? [])],
          params.scopes,
        ),
        server: { version: "test", bootId: "memory-boot-a", connId: "memory-connection" },
      },
    }),
  );
  const gateway = gatewayHarness.gateway;
  let mutationQueue = Promise.resolve();
  const runtimeConfig = {
    state: {
      client: {},
      connected: true,
      configSaving: false,
      configApplying: false,
      configForm: params.configObject,
      bootstrapConfig: params.bootstrapConfig,
      configSnapshot: null,
    },
    subscribe: (notify: () => void) => {
      runtimeListeners.add(notify);
      return () => runtimeListeners.delete(notify);
    },
    lookupSchemaPath: vi.fn(() =>
      params.lookupSchemaPath
        ? params.lookupSchemaPath(schemaLookups++)
        : Promise.resolve({ type: "object" }),
    ),
    patchForm: params.patchForm ?? vi.fn(),
    removeFormValue: vi.fn(),
    waitForPendingWrites: params.waitForPendingWrites ?? (() => Promise.resolve()),
    refresh: vi.fn(params.refresh ?? (() => Promise.resolve())),
    runExternalMutation: vi.fn(
      (task: (client: unknown) => Promise<unknown>, options?: { canDispatch?: () => boolean }) => {
        const connection = gateway.snapshot;
        const scope = connectionLifecycle.capture();
        const run = async () => {
          await runtimeConfig.waitForPendingWrites();
          if (
            !scope ||
            !connectionLifecycle.isCurrent(scope) ||
            options?.canDispatch?.() === false
          ) {
            return { ok: false as const, error: "Connection changed before the update started." };
          }
          try {
            const value = await task(connection.client);
            try {
              await runtimeConfig.refresh();
              return { ok: true as const, value, refresh: { ok: true as const } };
            } catch (error) {
              return {
                ok: true as const,
                value,
                refresh: { ok: false as const, error: (error as Error).message },
              };
            }
          } catch (error) {
            return { ok: false as const, error: (error as Error).message };
          }
        };
        const pending = mutationQueue.then(run, run);
        mutationQueue = pending.then(
          () => undefined,
          () => undefined,
        );
        return pending;
      },
    ),
    ensureLoaded: () => Promise.resolve(),
  };
  const context = {
    basePath: params.basePath ?? "",
    gateway,
    runtimeConfig,
    plugins: {
      reportError: vi.fn(),
      async loadSettingsView(placement: { section: string; panel: string }, signal: AbortSignal) {
        return {
          signal,
          dispose() {},
          view: {
            placement,
            mount(container: HTMLElement, viewContext: ControlUiSettingsContext) {
              const view = { context: viewContext, snapshot: viewContext.props };
              settingsViews.push(view);
              const marker = document.createElement("div");
              marker.dataset.settingsView = `${placement.section}/${placement.panel}`;
              container.append(marker);
              return {
                update(snapshot: ControlUiSettingsSnapshot) {
                  view.snapshot = snapshot;
                },
                dispose() {
                  marker.remove();
                },
              };
            },
          },
        };
      },
    },
    agents: {
      state: {
        agentsList: {
          defaultId: params.agents?.[0]?.id ?? "main",
          agents: params.agents ?? [{ id: "main" }],
        },
        agentsLoading: false,
        agentsError: null,
      },
      subscribe: () => () => undefined,
      ensureList: () => Promise.resolve(),
    },
    navigate: params.navigate ?? vi.fn(),
    replace: params.replace ?? vi.fn(),
  } as unknown as ApplicationContext;
  const settingsAgentSelection = createAgentSelectionCapability(
    {
      connection: { gatewayUrl: "ws://memory.test" },
      snapshot: { assistantAgentId: params.selectedAgentId ?? params.agents?.[0]?.id ?? "main" },
      subscribe: () => () => undefined,
    },
    context.agents,
    undefined,
    undefined,
    { requireConfiguredAgent: true },
  );
  if (params.selectedAgentId) {
    settingsAgentSelection.set(params.selectedAgentId);
  }
  Object.assign(context, { settingsAgentSelection });
  const [revision, setRevision] = createSignal(0);
  const input: Omit<MemorySettingsPageProps, "admittedRoute"> = {
    configObject: params.configObject,
    routeData: params.routeData ?? memoryTabRoute("settings"),
    mutationDisabled: false,
    pluginsHref: "",
    memoryImportHref: "",
    buildEditor: () => null,
  };
  const element = Object.assign(createApplicationContextProvider(context), {
    configObject: input.configObject,
    routeData: input.routeData,
  });
  Object.defineProperties(element, {
    configObject: {
      get: () => input.configObject,
      set: (value: Record<string, unknown>) => {
        input.configObject = value;
        runtimeConfig.state = { ...runtimeConfig.state, configForm: value };
        for (const notify of runtimeListeners) {
          notify();
        }
        setRevision((n) => n + 1);
      },
    },
    routeData: {
      get: () => input.routeData,
      set: (value: ConfigRouteData | null) => {
        input.routeData = value;
        setRevision((n) => n + 1);
      },
    },
  });
  if (element.routeData) {
    element.routeData = {
      ...element.routeData,
      agentSelectionIntent: {
        owner: settingsAgentSelection,
        revision: settingsAgentSelection.intentRevision,
      },
    };
  }
  const connectionLifecycle = createGatewayConnectionLifecycle(context.gateway.snapshot);
  const provider = createSolidApplicationContextProvider(context);
  pageMounts.set(
    element,
    () =>
      mountSolid(
        () => {
          const state = createConfigPage(completeConfigContext(context), () => ({
            pageId: "memory",
            routeData: (revision(), input.routeData),
          }));
          return (
            <MemorySettingsPage
              configObject={(revision(), input.configObject)}
              routeData={(revision(), input.routeData)}
              admittedRoute={state.admittedRoute}
              mutationDisabled={input.mutationDisabled}
              pluginsHref={input.pluginsHref}
              memoryImportHref={input.memoryImportHref}
              buildEditor={input.buildEditor}
            />
          );
        },
        { container: element, wrapper: provider.wrapper },
      ).unmount,
  );
  const publishGateway = (snapshot: ApplicationGatewaySnapshot) => {
    connectionLifecycle.transition(snapshot);
    gatewayHarness.publish(snapshot);
  };
  const setPhase = (phase: "connected" | "disconnected") => {
    runtimeConfig.state = { ...runtimeConfig.state, connected: phase === "connected" };
    publishGateway({ ...gateway.snapshot, phase: phase === "connected" ? "connected" : "offline" });
    for (const notify of runtimeListeners) {
      notify();
    }
  };
  const publishPluginGeneration = (generation: number) => {
    publishGateway({
      ...gateway.snapshot,
      pluginCapabilities: { ok: true, generation, descriptors: [] },
    });
  };
  const setBootId = (bootId: string | undefined) => {
    const hello = gateway.snapshot.hello;
    if (!hello) {
      throw new Error("Missing Memory fixture hello");
    }
    publishGateway({
      ...gateway.snapshot,
      hello: { ...hello, server: { ...hello.server, bootId } },
    });
  };
  const setScopes = (scopes: string[]) => {
    const hello = gateway.snapshot.hello;
    if (!hello?.auth) {
      throw new Error("Missing Memory fixture auth");
    }
    publishGateway({ ...gateway.snapshot, hello: { ...hello, auth: { ...hello.auth, scopes } } });
  };
  return {
    element,
    settingsAgentSelection,
    request,
    setPhase,
    publishPluginGeneration,
    setBootId,
    setScopes,
    setMethods(methods: string[]) {
      const hello = gateway.snapshot.hello;
      if (!hello) {
        throw new Error("Missing Memory fixture hello");
      }
      publishGateway({
        ...gateway.snapshot,
        hello: { ...hello, features: { ...hello.features, methods } },
      });
    },
    refresh: runtimeConfig.refresh,
    runExternalMutation: runtimeConfig.runExternalMutation,
    lookupSchemaPath: runtimeConfig.lookupSchemaPath,
    runtimeConfig,
    settingsViews,
    context,
    replaceClient() {
      publishGateway({ ...gateway.snapshot, client: createTestGatewayClient(request) });
    },
  };
}

export function createMemoryTestDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

export function addonStatus(element: HTMLElement, label: string): string | null {
  const row = [...element.querySelectorAll(".settings-row")].find((entry) =>
    entry.textContent?.includes(label),
  );
  return row?.querySelector(".settings-status")?.textContent?.trim() ?? null;
}

export function addonSwitch(element: HTMLElement, label: string) {
  const row = [...element.querySelectorAll(".settings-row--toggle")].find((entry) =>
    entry.textContent?.includes(label),
  );
  return row?.querySelector<HTMLInputElement>(".settings-toggle__input") ?? null;
}

export function toggleAddon(element: HTMLElement, label: string, checked: boolean) {
  const control = addonSwitch(element, label);
  if (!control) {
    throw new Error(`Missing add-on toggle: ${label}`);
  }
  control.checked = checked;
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

export function activeEngine(element: HTMLElement): string | null {
  return (
    element.querySelector<HTMLSelectElement>("select[aria-label='Memory engine']")?.value ?? null
  );
}

export function selectEngine(element: HTMLElement, value: string) {
  const select = element.querySelector<HTMLSelectElement>("select[aria-label='Memory engine']");
  if (!select || ![...select.options].some((option) => option.value === value)) {
    throw new Error(`Missing memory engine: ${value}`);
  }
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
