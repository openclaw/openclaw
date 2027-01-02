import { registerListener } from "../../../src/shared/listeners.ts";
import type { GatewayEventFrame, GatewayEventListener } from "../api/gateway.ts";
import type {
  ApplicationContext,
  ApplicationGateway,
  ApplicationGatewaySnapshot,
} from "../app/context-types.ts";
import type { MentionsCapability } from "../app/mentions.ts";

export const hiddenScopeUpgradeCapability = {
  state: { phase: "hidden" as const },
  activate: () => undefined,
  request: () => undefined,
  retry: () => undefined,
  cancel: () => undefined,
  subscribe: () => () => undefined,
  dispose: () => undefined,
} satisfies ApplicationContext["scopeUpgrade"];

const unavailableMentionsCapability = {
  snapshot: {
    phase: "unavailable",
    items: [],
    mutedPluginIds: [],
    dismissing: [],
    error: null,
  },
  refresh: async () => undefined,
  dismiss: async () => undefined,
  mutePlugin: async () => undefined,
  subscribe: () => () => undefined,
  dispose: () => undefined,
} satisfies MentionsCapability;

export const emptySidebarAttentionStore = {
  entries: [],
  seen: undefined,
  markSeen: () => undefined,
  reefReviews: undefined,
  hasFailedAutomation: false,
  pluginNotifications: undefined,
  refreshOpenClawId: () => undefined,
  activate: () => unavailableMentionsCapability,
  dismiss: () => undefined,
  isAutomationResultRead: () => true,
  markAutomationResultRead: () => undefined,
  subscribe: () => () => undefined,
  dispose: () => undefined,
} satisfies ApplicationContext["sidebarAttention"];

export function normalizeApplicationContext(value: ApplicationContext): ApplicationContext {
  if (!value.sidebarAttention) {
    Object.assign(value, { sidebarAttention: emptySidebarAttentionStore });
  }
  return value;
}

export function createApplicationGatewaySnapshot(
  overrides: Partial<ApplicationGatewaySnapshot> = {},
): ApplicationGatewaySnapshot {
  return {
    client: null,
    phase: "stopped",
    offlineStable: false,
    hello: null,
    canvasPluginSurfaceUrl: null,
    assistantAgentId: null,
    sessionKey: "",
    lastError: null,
    lastErrorCode: null,
    ...overrides,
  };
}

export function createApplicationGateway(
  initial: ApplicationGatewaySnapshot = createApplicationGatewaySnapshot(),
) {
  let snapshot = initial;
  const listeners = new Set<(value: ApplicationGatewaySnapshot) => void>();
  const eventListeners = new Set<GatewayEventListener>();
  const gateway = {
    connectionRevision: 0,
    connection: { gatewayUrl: "ws://gateway.example.test", token: "", password: "" },
    get snapshot() {
      return snapshot;
    },
    connect: () => undefined,
    subscribe: (listener: (value: ApplicationGatewaySnapshot) => void) =>
      registerListener(listeners, listener),
    subscribeEvents: (listener: GatewayEventListener) => registerListener(eventListeners, listener),
  } as unknown as ApplicationGateway;
  return {
    gateway,
    publishEvent: (event: GatewayEventFrame) =>
      Array.from(eventListeners).forEach((listener) => listener(event)),
    publish(this: void, next: ApplicationGatewaySnapshot) {
      snapshot = next;
      listeners.forEach((listener) => listener(snapshot));
    },
  };
}

export function createNavigationPreferencesFixture(): ApplicationContext["navigation"] {
  let snapshot: ApplicationContext["navigation"]["snapshot"] = {
    navCollapsed: false,
    navWidth: 258,
    sidebarEntries: [],
    pinnedAgentIds: [],
  };
  const listeners = new Set<(next: typeof snapshot) => void>();
  return {
    get snapshot() {
      return snapshot;
    },
    update(patch) {
      snapshot = { ...snapshot, ...patch };
      listeners.forEach((listener) => listener(snapshot));
    },
    subscribe: (listener) => registerListener(listeners, listener),
  };
}
