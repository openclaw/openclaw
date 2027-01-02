/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import type { SidebarRecentSession } from "../components/app-sidebar-session-types.ts";
import type { SessionListScope } from "../lib/sessions/session-types.ts";
import {
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
} from "./gateway-store.test-support.ts";
import {
  startNativeGatewayHealthReporting,
  type UnreadSessionsSource,
} from "./native-gateway-health.runtime.ts";

const HEALTH = "__OPENCLAW_NATIVE_GATEWAY_HEALTH__";
const EVENT = "openclaw:native-gateway-health-changed";
const BADGE = "__OPENCLAW_NATIVE_UNREAD_BADGE__";
const cleanups: (() => void)[] = [];

beforeEach(() => {
  Reflect.set(window, BADGE, true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
});

afterEach(async () => {
  cleanups
    .splice(0)
    .toReversed()
    .forEach((cleanup) => cleanup());
  await vi.dynamicImportSettled();
  Reflect.deleteProperty(window, HEALTH);
  Reflect.deleteProperty(window, BADGE);
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

function reportingContext(
  gateway: ReturnType<typeof createGatewayStoreTestStore>["gateway"],
): Parameters<typeof startNativeGatewayHealthReporting>[0] {
  return {
    gateway,
    sessions: {
      archiveVisibility: () => undefined,
      subscribeList: () => () => undefined,
      setBackgroundLists: () => undefined,
    },
  };
}

const unread = () => Reflect.get(window, HEALTH).unreadSessions;

function unreadSource(overrides: Partial<UnreadSessionsSource> = {}): UnreadSessionsSource {
  return {
    isConnected: true,
    snapshot: { synchronize: () => undefined },
    sidebarSnapshot: null,
    rosterSessionSource: null,
    expandedAgentId: () => "main",
    getSessionNavigationState: vi.fn(),
    selectedAgentSessionRows: () => [],
    catalogSessionRows: () => new Map(),
    reconciledSidebarZone: () => ({ entries: [], sessionRows: new Map() }),
    sidebarAgentsMode: "chip",
    sessionData: {
      synchronize: vi.fn(),
      childSessionQueries: new Map(),
      sessionListQuery: (agentId) => ({ agentId }),
    },
    mainSessionRow: () => null,
    projectHomeSession: vi.fn(),
    ...overrides,
  };
}

// SAFETY: The reporter reads only identity, visibility, unread state and children from a row.
const unreadRow = (key: string, fields: object = {}) =>
  ({ key, unread: true, children: [], ...fields }) as unknown as SidebarRecentSession;

async function report(
  context: Parameters<typeof startNativeGatewayHealthReporting>[0],
  source: UnreadSessionsSource,
) {
  context.unreadBadge?.report(source);
  await Promise.resolve();
}

function connectedStore() {
  const store = createGatewayStoreTestStore();
  cleanups.push(() => store.gateway.stop());
  store.gateway.start();
  store.current().testOptions.onHello?.(GATEWAY_STORE_TEST_HELLO);
  return store;
}

describe("native dashboard connection health", () => {
  it.each([false, true])(
    "reports failure until recovery or intentional stop (admitted=%s)",
    (admitted) => {
      const { gateway, current } = createGatewayStoreTestStore();
      cleanups.push(() => gateway.stop());
      gateway.start();
      if (admitted) {
        current().testOptions.onHello?.(GATEWAY_STORE_TEST_HELLO);
      }
      const events = vi.fn();
      window.addEventListener(EVENT, events);
      cleanups.push(() => window.removeEventListener(EVENT, events));
      const stop = startNativeGatewayHealthReporting(reportingContext(gateway));
      cleanups.push(stop);
      const gatewayUrl = gateway.connection.gatewayUrl;
      if (admitted) {
        expect(Reflect.get(window, HEALTH)).toEqual({ gatewayUrl, health: "ok" });
        expect(events).toHaveBeenCalledOnce();
        gateway.setSessionKey("agent:main:another");
        expect(events).toHaveBeenCalledOnce();
      }
      current().testOptions.onClose?.(
        admitted
          ? { code: 1006, reason: "socket lost", willRetry: true }
          : { code: 4008, reason: "connect failed", willRetry: false },
      );
      expect(Reflect.get(window, HEALTH)).toEqual({ gatewayUrl, health: "error" });
      if (admitted) {
        current().testOptions.onHello?.(GATEWAY_STORE_TEST_HELLO);
        expect(Reflect.get(window, HEALTH)).toEqual({ gatewayUrl, health: "ok" });
      } else {
        expect(gateway.snapshot.phase).toBe("stopped");
        expect(gateway.snapshot.lastError).toContain("4008");
      }
      gateway.stop();
      expect(Reflect.get(window, HEALTH)).toEqual({ gatewayUrl, health: "unknown" });
      stop();
      events.mockClear();
      gateway.start();
      current().testOptions.onHello?.(GATEWAY_STORE_TEST_HELLO);
      expect(events).not.toHaveBeenCalled();
      expect(Reflect.get(window, HEALTH)).toEqual({ gatewayUrl, health: "unknown" });
    },
  );

  it("counts each unread row, child, catalog row, pin and Home session once", async () => {
    const context = reportingContext(connectedStore().gateway);
    context.sessions.archiveVisibility = (key) => (key === "archiving" ? "pending" : undefined);
    cleanups.push(startNativeGatewayHealthReporting(context));
    const child = unreadRow("child");
    const parent = unreadRow("parent", { children: [child] });
    const pins = [
      parent,
      unreadRow("rail", { children: [unreadRow("rail-child")] }),
      unreadRow("list", { pinnable: true }),
      unreadRow("archived", { archived: true }),
      unreadRow("archiving"),
      unreadRow("list-snoozed", { pinnable: true, snoozedUntil: Date.now() + 60_000 }),
    ];
    const source = unreadSource({
      selectedAgentSessionRows: () => [parent, unreadRow("read", { unread: false }), child],
      catalogSessionRows: () => new Map([["catalog", unreadRow("catalog")]]),
      reconciledSidebarZone: () => ({
        entries: pins.map(({ key }) => ({
          type: "session" as const,
          key,
          ...(key.startsWith("list") ? {} : { rail: true as const }),
        })),
        sessionRows: new Map(pins.map((row) => [row.key, row])),
      }),
      rosterSessionSource: { agentIds: ["home", "read", "absent"] },
      // SAFETY: The reporter only passes the main row through to projectHomeSession.
      mainSessionRow: (id) => (id === "absent" ? null : {}) as GatewaySessionRow | null,
      projectHomeSession: (_row, key) => ({
        key,
        unread: true,
        metadataVisible: true,
        children: [],
      }),
    });
    await report(context, source);
    // parent, child, catalog, rail, list and home.
    expect(unread()).toBe(6);
    await report(context, { ...source, sidebarAgentsMode: "roster" });
    expect(unread()).toBe(5);
  });

  it("counts and keeps its lists current only in the window that owns the badge", async () => {
    Reflect.deleteProperty(window, BADGE);
    const context = reportingContext(connectedStore().gateway);
    const stopList = vi.fn();
    context.sessions.subscribeList = vi.fn(() => stopList);
    context.sessions.setBackgroundLists = vi.fn();
    cleanups.push(startNativeGatewayHealthReporting(context));
    const child: SessionListScope = { spawnedBy: "agent:main:parent" };
    const roster = { binding: null, background: false, synchronize: vi.fn() };
    const source = unreadSource({ selectedAgentSessionRows: () => [unreadRow("one")] });
    Object.assign(source.sessionData, {
      roster,
      childSessionQueries: new Map([["agent:main:parent", { scope: child }]]),
    });
    const setOwner = async (owner: boolean) => {
      Reflect.set(window, BADGE, owner);
      window.dispatchEvent(new Event("openclaw:native-unread-badge-changed"));
      await Promise.resolve();
    };
    await report(context, source);
    expect(unread()).toBeUndefined();
    expect(context.sessions.subscribeList).not.toHaveBeenCalled();
    await setOwner(true);
    expect(unread()).toBe(1);
    expect(context.sessions.subscribeList).toHaveBeenCalledOnce();
    expect(context.sessions.setBackgroundLists).toHaveBeenLastCalledWith([
      { agentId: "main" },
      child,
    ]);
    expect(roster.background).toBe(true);
    await setOwner(false);
    expect(unread()).toBeUndefined();
    expect(stopList).toHaveBeenCalledOnce();
    expect(context.sessions.setBackgroundLists).toHaveBeenLastCalledWith([]);
    expect(roster.background).toBe(false);
  });

  it("wakes the Dock once per total and drops the count with its connection", async () => {
    const { gateway, current } = connectedStore();
    const context = reportingContext(gateway);
    cleanups.push(startNativeGatewayHealthReporting(context));
    const events = vi.fn();
    window.addEventListener(EVENT, events);
    cleanups.push(() => window.removeEventListener(EVENT, events));
    const source = unreadSource({ selectedAgentSessionRows: () => [unreadRow("one")] });
    await report(context, source);
    await report(context, source);
    expect(events).toHaveBeenCalledOnce();
    expect(unread()).toBe(1);
    current().testOptions.onClose?.({ code: 1006, reason: "lost", willRetry: true });
    await report(context, source);
    expect(unread()).toBeUndefined();
    current().testOptions.onHello?.(GATEWAY_STORE_TEST_HELLO);
    await report(context, source);
    expect(unread()).toBe(1);
  });

  it("updates the Dock when the window is hidden right after a session is read", async () => {
    const context = reportingContext(connectedStore().gateway);
    cleanups.push(startNativeGatewayHealthReporting(context));
    await report(context, unreadSource({ selectedAgentSessionRows: () => [unreadRow("one")] }));
    expect(unread()).toBe(1);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await report(context, unreadSource());
    expect(unread()).toBe(1);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(unread()).toBeUndefined();
  });

  it("reports endpoint changes and cannot be overwritten by a replaced client", () => {
    const { gateway, current } = connectedStore();
    const stop = startNativeGatewayHealthReporting(reportingContext(gateway));
    cleanups.push(stop);
    const oldClient = current();
    const gatewayUrl = "wss://other.example/control";
    gateway.connect({ gatewayUrl });
    expect(Reflect.get(window, HEALTH)).toEqual({ gatewayUrl, health: "unknown" });
    current().testOptions.onHello?.(GATEWAY_STORE_TEST_HELLO);
    oldClient.testOptions.onClose?.({ code: 1006, reason: "old socket", willRetry: false });
    expect(Reflect.get(window, HEALTH)).toEqual({ gatewayUrl, health: "ok" });
    stop();
    expect(Reflect.get(window, HEALTH)).toEqual({ gatewayUrl, health: "unknown" });
  });
});
