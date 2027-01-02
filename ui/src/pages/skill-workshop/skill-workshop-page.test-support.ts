import { vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import {
  createApplicationGatewaySnapshot,
  normalizeApplicationContext,
} from "../../test-helpers/application-context-fixtures.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";

export function createRuntimeConfigStub(options?: {
  sourceConfig?: Record<string, unknown>;
  patch?: ReturnType<typeof vi.fn>;
}) {
  return {
    state: {
      configSnapshot: options?.sourceConfig
        ? { hash: "hash-1", sourceConfig: options.sourceConfig }
        : null,
      configLoading: false,
      lastError: null as string | null,
    },
    ensureLoaded: vi.fn(async () => undefined),
    ensureDisplayLoaded: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    patch: options?.patch ?? vi.fn(async () => true),
    subscribe: () => () => undefined,
  };
}

export function createContext(
  request: ReturnType<typeof vi.fn>,
  options?: {
    methods?: string[];
    scopes?: string[];
    runtimeConfig?: ReturnType<typeof createRuntimeConfigStub>;
    search?: string;
    withoutPlugin?: boolean;
  },
): ApplicationContext {
  const client = { request } as unknown as GatewayBrowserClient;
  const snapshot: ApplicationGatewaySnapshot = createApplicationGatewaySnapshot({
    client,
    phase: "connected",
    hello: gatewayHelloForMethods(
      options?.withoutPlugin
        ? (options.methods ?? [])
        : ["skills.workshop.list", ...(options?.methods ?? [])],
      options?.scopes,
    ),
    assistantAgentId: "research",
    sessionKey: "global",
  });
  const subscribe = () => () => undefined;
  const location = { pathname: "/skills/workshop", search: options?.search ?? "" };
  const routeListeners = new Set<() => void>();
  const go = (route: string, next?: { search?: string }) => {
    if (route === "skill-workshop") {
      location.search = next?.search ?? "";
      for (const listener of routeListeners) {
        listener();
      }
    }
  };
  const selectionListeners = new Set<() => void>();
  const selectionState = { selectedId: "research" };
  return normalizeApplicationContext({
    basePath: "",
    gateway: { snapshot, subscribe },
    config: {
      current: { assistantIdentity: { name: "OpenClaw" } },
      subscribe,
    },
    agents: { state: { agentsList: null }, subscribe },
    agentSelection: {
      state: selectionState,
      set: vi.fn((selectedId: string) => {
        selectionState.selectedId = selectedId;
        for (const listener of selectionListeners) {
          listener();
        }
      }),
      subscribe: (listener: () => void) => {
        selectionListeners.add(listener);
        return () => selectionListeners.delete(listener);
      },
    },
    agentIdentity: { get: () => ({ agentId: "research", name: "Research" }), subscribe },
    sessions: {
      state: { result: null, loading: false },
      presentation: {
        result: null,
        agentId: null,
        resultCached: false,
      } satisfies ApplicationContext["sessions"]["presentation"],
    },
    runtimeConfig: options?.runtimeConfig ?? createRuntimeConfigStub(),
    chatSubmissions: { retain: vi.fn() },
    navigate: vi.fn(go),
    replace: vi.fn(go),
    router: {
      subscribe: (listener: () => void) => {
        routeListeners.add(listener);
        return () => routeListeners.delete(listener);
      },
      getState: () => ({ location: { ...location } }),
    },
  } as unknown as ApplicationContext);
}
