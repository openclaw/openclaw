import { createRouter, type RouteLocation } from "@openclaw/uirouter";
import { createComponent, createSignal, flush } from "solid-js";
import { onTestFinished, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import type {
  ApplicationContext,
  ApplicationGateway,
  ApplicationGatewaySnapshot,
} from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import { createInitialConfigState } from "../../lib/config/config-state-model.ts";
import type {
  PluginCatalogItem,
  PluginDiscoveryDetailResult,
  PluginListResult,
  PluginsInspectResult,
} from "../../lib/plugins/index.ts";
import { ControlUiPluginRuntime } from "../../plugins/control-ui-runtime.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid, cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { createPluginDeclaredSurface } from "../../test-helpers/plugins-e2e-fixtures.test-support.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { PluginsPage } from "./plugins-page.tsx";
import type { PluginsRouteData } from "./route-data.ts";
import type { DetailProps } from "./settings-view.tsx";

type RequestHandler = (
  method: string,
  params: unknown,
  options?: Parameters<GatewayBrowserClient["request"]>[2],
) => Promise<unknown>;

const PLUGINS_GATEWAY_HELLO = gatewayHelloForMethods([
  "config.set",
  "plugins.inspect",
  "plugins.install",
  "plugins.list",
  "plugins.reload",
  "plugins.setEnabled",
  "plugins.uninstall",
]);

type GatewayHarness = {
  gateway: ApplicationGateway;
  publishPlugins: () => void;
  emit: (
    client: GatewayBrowserClient | null,
    connected: boolean,
    overrides?: Partial<ApplicationGatewaySnapshot>,
  ) => ApplicationGatewaySnapshot;
};

type TestPluginsPage = HTMLElement & {
  surface: "discovery" | "settings";
  routeData?: PluginsRouteData;
  readonly updateComplete: Promise<boolean>;
};

export type RuntimeConfigTestState = {
  connected?: boolean;
  configFormDirty: boolean;
  lastError: string | null;
  configSnapshot?: { sourceConfig: Record<string, unknown>; hash: string } | null;
};

export function createPlugin(overrides: Partial<PluginCatalogItem> = {}): PluginCatalogItem {
  return {
    id: "workboard",
    name: "Workboard",
    description: t("subtitles.workboard"),
    origin: "bundled",
    installed: true,
    enabled: false,
    state: "disabled",
    featured: true,
    order: 10,
    ...overrides,
  };
}

export function createResult(
  pluginOrPlugins: PluginCatalogItem | PluginCatalogItem[] = createPlugin(),
): PluginListResult {
  return {
    plugins: Array.isArray(pluginOrPlugins) ? pluginOrPlugins : [pluginOrPlugins],
    diagnostics: [],
    mutationAllowed: true,
  };
}

export function createPluginSettingsDetailProps(
  result: PluginListResult,
  overrides: Partial<DetailProps> = {},
): DetailProps {
  return {
    connected: true,
    loading: false,
    result,
    error: null,
    busy: {},
    messages: {},
    iconUrls: {},
    canMutate: true,
    mutationBlockedReason: null,
    configBusy: false,
    configSchemaLoading: false,
    configRead: undefined,
    configSchemaRead: undefined,
    configError: null,
    canEditConfig: true,
    configValue: {},
    configHints: {},
    rawConfigSchema: null,
    settingsContext: createContext(createApplicationGateway().gateway),
    pluginId: "workboard",
    inspection: null,
    inspectionRead: { receipt: () => null, value: () => null },
    backHref: "/settings/plugins",
    backLabel: "Plugins",
    tab: "readme",
    onBack: vi.fn(),
    onRetryInspection: vi.fn(),
    onTabChange: vi.fn(),
    onIconError: vi.fn(),
    onSetEnabled: vi.fn(),
    onUninstall: vi.fn(),
    onConfigPatch: vi.fn(),
    onConfigRemove: vi.fn(),
    onConfigReload: vi.fn(),
    onConfigReadRetry: vi.fn(),
    onConfigWriteRetry: vi.fn(),
    onRefresh: vi.fn(),
    ...overrides,
  };
}

export function createDiscoveryDetail(plugin = createPlugin()): PluginDiscoveryDetailResult {
  return {
    plugin: {
      id: `catalog:${plugin.id}`,
      catalog: {
        name: plugin.name,
        family: "code-plugin",
        official: plugin.origin === "official",
        categories: [],
      },
      local: {
        pluginId: plugin.installed ? plugin.id : undefined,
        present: plugin.installed,
        installed: plugin.installed,
        enabled: plugin.enabled,
        state: plugin.state,
        action: plugin.installed ? "manage" : "install",
        install: plugin.install,
      },
    },
    detail: {
      origin: "clawhub",
      packageName: plugin.packageName ?? plugin.id,
      topics: [],
      configuration: [],
      mcpServers: [],
      skills: [],
      versions: [],
    },
  };
}

export function createInspectResult(
  overrides: Partial<PluginsInspectResult> = {},
): PluginsInspectResult {
  return {
    ok: true,
    reviewToken: "review-token-workboard",
    plugin: {
      id: "workboard",
      name: "Workboard",
      origin: "global",
      installed: true,
      enabled: false,
    },
    source: { kind: "npm", packageName: "workboard" },
    declared: createPluginDeclaredSurface(),
    components: {
      mapped: [],
      skills: [],
      mcpServers: [],
      commands: [],
      hooks: [],
      lspServers: [],
      unavailable: { capabilities: [], mcpServers: [], lspServers: [] },
    },
    grants: {
      hooks: {
        allowPromptInjection: { effective: true },
        allowConversationAccess: { effective: false },
      },
    },
    ...overrides,
  };
}

export function createPluginsRouteLocation(url = "/settings/plugins"): RouteLocation {
  const parsed = new URL(url, "https://control.test");
  return {
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
  };
}

const routeInventories = new WeakMap<
  PluginsRouteData,
  { client: GatewayBrowserClient; result: PluginListResult }
>();
const nextInventories = new WeakMap<GatewayBrowserClient, PluginListResult>();

export function createPluginsRouteData(
  gateway: ApplicationGateway,
  result: PluginListResult | null = createResult(),
  location = createPluginsRouteLocation(),
): PluginsRouteData {
  const data = { location };
  const client = gateway.snapshot.client;
  if (client && result) {
    routeInventories.set(data, { client, result });
  }
  return data;
}

export function createClient(handler: RequestHandler) {
  const request = vi.fn(handler);
  const client = {
    request(
      method: string,
      params: unknown,
      ...options: [] | [Parameters<GatewayBrowserClient["request"]>[2]]
    ) {
      const inventory = nextInventories.get(client);
      if (method === "plugins.list" && inventory) {
        nextInventories.delete(client);
        return Promise.resolve(inventory);
      }
      return request(method, params, ...options);
    },
    addEventListener: () => () => {},
  } as unknown as GatewayBrowserClient;
  return { client, request };
}

function createSnapshot(
  client: GatewayBrowserClient | null,
  connected: boolean,
): ApplicationGatewaySnapshot {
  return createApplicationGatewaySnapshot({
    client,
    phase: connected ? "connected" : "reconnecting",
    hello: PLUGINS_GATEWAY_HELLO,
    assistantAgentId: "main",
    sessionKey: "main",
  });
}

export function createPluginCapabilities(
  generation: number,
  methods: string[] = [],
): NonNullable<ApplicationGatewaySnapshot["pluginCapabilities"]> {
  return {
    ok: true,
    generation,
    descriptors: [],
    methods,
    controlUiTabs: [],
    controlUiWidgetKinds: [],
    pluginSurfaceUrls: {},
  };
}

export function createGateway(client: GatewayBrowserClient, connected = true): GatewayHarness {
  let snapshot = createSnapshot(client, connected);
  const listeners = new Set<(next: ApplicationGatewaySnapshot) => void>();
  const gateway = {
    get snapshot() {
      return snapshot;
    },
    connection: { gatewayUrl: "ws://localhost", token: "", password: "", bootstrapToken: "" },
    connectionRevision: 0,
    eventLog: [],
    eventLogRevision: 0,
    loadSelfProfile: async () => null,
    connect: () => undefined,
    defer: () => false,
    setSessionKey: () => undefined,
    start: () => undefined,
    stop: () => undefined,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeEventLog: () => () => undefined,
    subscribeEvents: () => () => undefined,
  } satisfies ApplicationGateway;
  return {
    gateway,
    publishPlugins() {
      snapshot = {
        ...snapshot,
        pluginCapabilities: createPluginCapabilities(
          (snapshot.pluginCapabilities?.generation ?? 0) + 1,
          snapshot.hello?.features?.methods ?? [],
        ),
      };
      for (const listener of listeners) {
        listener(snapshot);
      }
    },
    emit(nextClient, nextConnected, overrides = {}) {
      snapshot = { ...createSnapshot(nextClient, nextConnected), ...overrides };
      for (const listener of listeners) {
        listener(snapshot);
      }
      return snapshot;
    },
  };
}

type RuntimeConfigTestHarness = {
  runtimeConfig: {
    state: RuntimeConfigTestState;
    canSet: boolean;
    refresh: ApplicationContext["runtimeConfig"]["refresh"];
    ensureLoaded: ReturnType<typeof vi.fn<() => Promise<undefined>>>;
    ensureDisplayLoaded: ReturnType<typeof vi.fn<() => Promise<undefined>>>;
    ensureSchemaLoaded: ReturnType<typeof vi.fn<() => Promise<undefined>>>;
    refreshSchema: ReturnType<typeof vi.fn<() => Promise<undefined>>>;
    retry: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
    patch: ReturnType<
      typeof vi.fn<(options: { raw: Record<string, unknown>; note: string }) => Promise<boolean>>
    >;
    patchForm: ReturnType<typeof vi.fn<ApplicationContext["runtimeConfig"]["patchForm"]>>;
    removeFormValue: ReturnType<
      typeof vi.fn<ApplicationContext["runtimeConfig"]["removeFormValue"]>
    >;
    save: ReturnType<typeof vi.fn<ApplicationContext["runtimeConfig"]["save"]>>;
    flushFormChanges: ReturnType<
      typeof vi.fn<ApplicationContext["runtimeConfig"]["flushFormChanges"]>
    >;
    patchFromSnapshot: ApplicationContext["runtimeConfig"]["patchFromSnapshot"];
    runExternalMutation: ApplicationContext["runtimeConfig"]["runExternalMutation"];
    subscribe: (listener: (state: RuntimeConfigTestState) => void) => () => void;
  };
  notify: () => void;
};

export function createRuntimeConfigHarness(
  refreshConfig: ApplicationContext["runtimeConfig"]["refresh"],
  runtimeConfigState: RuntimeConfigTestState,
  getClient?: () => GatewayBrowserClient | null,
): RuntimeConfigTestHarness {
  const listeners = new Set<(state: RuntimeConfigTestState) => void>();
  const patch = vi.fn<
    (options: { raw: Record<string, unknown>; note: string }) => Promise<boolean>
  >(async () => true);
  const patchForm = vi.fn<(path: Array<string | number>, value: unknown) => void>();
  const removeFormValue = vi.fn<(path: Array<string | number>) => void>();
  const save = vi.fn(async () => true);
  const runtimeConfig = {
    // Keep the fixture identity used by autosave notifications, with the owner's real defaults.
    state: Object.assign(runtimeConfigState, {
      ...createInitialConfigState(),
      ...runtimeConfigState,
    }),
    canSet: true,
    refresh: refreshConfig,
    ensureLoaded: vi.fn(async () => undefined),
    ensureDisplayLoaded: vi.fn(async () => undefined),
    ensureSchemaLoaded: vi.fn(async () => undefined),
    refreshSchema: vi.fn(async () => undefined),
    retry: vi.fn(async () => true),
    patch,
    patchForm,
    removeFormValue,
    save,
    flushFormChanges: vi.fn(async () => true),
    patchFromSnapshot: vi.fn(async (build) => {
      const config = runtimeConfigState.configSnapshot?.sourceConfig ?? {};
      const built = build(config);
      if ("error" in built) {
        runtimeConfigState.lastError = built.error;
        return false;
      }
      return patch(built.options);
    }),
    runExternalMutation: vi.fn(async (task) => {
      const client = getClient?.() ?? null;
      if (!client) {
        return {
          ok: false as const,
          reason: "unavailable" as const,
          error: "Configuration is unavailable; reconnect and try again.",
        };
      }
      try {
        const value = await task(client);
        try {
          await refreshConfig();
          return { ok: true as const, value, refresh: { ok: true as const } };
        } catch (error) {
          return {
            ok: true as const,
            value,
            refresh: {
              ok: false as const,
              error: error instanceof Error ? error.message : String(error),
            },
          };
        }
      } catch (error) {
        return {
          ok: false as const,
          reason: "error" as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
    subscribe(listener: (state: RuntimeConfigTestState) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    runtimeConfig,
    notify: () => {
      for (const listener of listeners) {
        listener(runtimeConfigState);
      }
    },
  };
}

export function createContext(
  gateway: ApplicationGateway,
  refreshConfig: ApplicationContext["runtimeConfig"]["refresh"] = vi.fn(async () => undefined),
  runtimeConfigState: RuntimeConfigTestState = {
    configFormDirty: false,
    lastError: null,
  },
  harness = createRuntimeConfigHarness(
    refreshConfig,
    runtimeConfigState,
    () => gateway.snapshot.client,
  ),
): ApplicationContext {
  const plugins = new ControlUiPluginRuntime(() => context);
  const agentSelection = createAgentSelectionCapability(gateway, {
    state: { agentsList: null },
    subscribe: () => () => {},
  });
  onTestFinished(() => {
    agentSelection.dispose();
    plugins.dispose();
  });
  const context = {
    gateway,
    agentSelection,
    plugins,
    overlays: {
      snapshot: { updateRunning: false, updateReconciliationPending: false },
      subscribe: vi.fn(() => () => {}),
    },
    basePath: "",
    resourceBasePath: "",
    router: createRouter({ routes: [] }),
    runtimeConfig: harness.runtimeConfig,
    navigate: vi.fn(),
    replace: vi.fn(),
  } as unknown as ApplicationContext;
  return context;
}

export async function settlePlugins(): Promise<boolean> {
  flush();
  await Promise.resolve();
  flush();
  await Promise.resolve();
  flush();
  return true;
}

export async function mountPage(
  context: ApplicationContext,
  routeData?: PluginsRouteData,
  surface: TestPluginsPage["surface"] = routeData?.location.pathname.includes("/settings/plugins")
    ? "settings"
    : "discovery",
): Promise<{ page: TestPluginsPage }> {
  function supplyInventory(data: PluginsRouteData | undefined) {
    const fixture = data && routeInventories.get(data);
    if (fixture) {
      nextInventories.set(fixture.client, fixture.result);
    }
    return () => fixture && nextInventories.delete(fixture.client);
  }
  const clearInitialInventory = supplyInventory(routeData);
  const provider = createSolidApplicationContextProvider(context);
  const [currentRouteData, setRouteData] = createSignal(routeData);
  const [currentSurface, setSurface] = createSignal(surface);
  const mounted = mountSolid(
    () =>
      createComponent(PluginsPage, {
        get routeData() {
          return currentRouteData();
        },
        get surface() {
          return currentSurface();
        },
      }),
    {
      wrapper: provider.wrapper,
    },
  );
  await settlePlugins();
  clearInitialInventory();
  const page = mounted.container.querySelector("openclaw-plugins-page") as TestPluginsPage;
  if (!page) {
    throw new Error("Plugins page did not render its host element");
  }
  Object.defineProperties(page, {
    routeData: {
      get: currentRouteData,
      set: (data: PluginsRouteData) => {
        const clearInventory = supplyInventory(data);
        setRouteData(data);
        flush();
        clearInventory();
      },
    },
    surface: { get: currentSurface, set: setSurface },
    updateComplete: { get: settlePlugins },
  });
  page.remove = () => mounted.unmount();
  return { page };
}

export async function clickPluginAction(page: HTMLElement, label: string): Promise<void> {
  const button = await waitForSolid(() => {
    const control = [...page.querySelectorAll<HTMLButtonElement>("button")].find(
      (element) =>
        element.getAttribute("aria-label") === label || element.textContent?.trim() === label,
    );
    if (!control) {
      throw new Error(`No plugin action matching ${label}`);
    }
    return control;
  });
  button.click();
  await settlePlugins();
}

export function findPluginSwitch(page: HTMLElement, name: string): HTMLInputElement | undefined {
  return [...page.querySelectorAll<HTMLInputElement>('input[role="switch"]')].find(
    (input) => input.getAttribute("aria-label") === name,
  );
}

export async function clickPluginSwitch(
  page: HTMLElement,
  name: string,
  checked: boolean,
): Promise<void> {
  const control = await waitForSolid(() => {
    const input = findPluginSwitch(page, name);
    if (input?.checked !== checked) {
      throw new Error(`No ${checked ? "enabled" : "disabled"} plugin switch for ${name}`);
    }
    return input;
  });
  control.click();
  await settlePlugins();
}

export function resetPluginsPageTestState(): void {
  cleanupSolid();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

export function methodCalls(request: ReturnType<typeof createClient>["request"], name: string) {
  return request.mock.calls.filter(([method]) => method === name);
}
