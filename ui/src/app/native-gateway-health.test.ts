/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  sidebarPinnedSessionRows,
  type SidebarRecentSession,
} from "../components/app-sidebar-session-types.ts";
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
    visibleSessionCatalogs: () => [],
    catalogRendererImport: { load: async () => undefined },
    reconciledSidebarZone: () => ({ entries: [], sessionRows: new Map() }),
    listedPinRows: (zone) => sidebarPinnedSessionRows(zone),
    scheduleSnoozeWake: vi.fn(),
    sidebarAgentsMode: "chip",
    sessionData: {
      synchronize: vi.fn(),
      rowListQueries: [{ agentId: "main" }],
      setRosterBackground: vi.fn(),
    },
    schedulePinWake: vi.fn(),
    mainSessionRow: () => null,
    projectHomeSession: vi.fn(),
    ...overrides,
  };
}

// SAFETY: The reporter reads only identity, visibility, unread state and children from a row.
const unreadRow = (key: string, fields: object = {}) =>
  ({ key, unread: true, children: [], ...fields }) as unknown as SidebarRecentSession;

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
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const context = reportingContext(connectedStore().gateway);
    context.sessions.archiveVisibility = (key) => (key === "archiving" ? "pending" : undefined);
    cleanups.push(startNativeGatewayHealthReporting(context));
    const count = async (overrides: Partial<UnreadSessionsSource>) => {
      context.unreadBadge?.report(unreadSource(overrides));
      await Promise.resolve();
      return unread();
    };
    const child = unreadRow("child");
    const parent = unreadRow("parent", { children: [child] });
    expect(
      await count({
        selectedAgentSessionRows: () => [parent, unreadRow("read", { unread: false }), child],
        catalogSessionRows: () => new Map([["catalog", unreadRow("catalog")]]),
      }),
    ).toBe(3);

    const leaf = unreadRow("grandchild");
    const middle = unreadRow("middle", { unread: false, children: [leaf] });
    expect(
      await count({
        selectedAgentSessionRows: () => [unreadRow("top", { unread: false, children: [middle] })],
        reconciledSidebarZone: () => ({
          entries: [{ type: "session", key: "middle", rail: true }],
          sessionRows: new Map([["middle", middle]]),
        }),
      }),
    ).toBe(1);
    expect(
      await count({
        sidebarAgentsMode: "roster",
        catalogSessionRows: () => new Map([["catalog", unreadRow("catalog")]]),
      }),
    ).toBeUndefined();

    const pins = [
      parent,
      unreadRow("rail"),
      unreadRow("rail-read", { unread: false, children: [unreadRow("rail-child")] }),
      unreadRow("list", { pinnable: true }),
      unreadRow("list-child"),
      unreadRow("list-restored", { snapshot: { pinnable: true } }),
      unreadRow("archived", { archived: true }),
      unreadRow("archiving"),
      unreadRow("list-snoozed", { pinnable: true, snoozedUntil: Date.now() + 60_000 }),
      unreadRow("rail-snoozed", { snoozedUntil: Date.now() + 60_000 }),
    ];
    expect(
      await count({
        selectedAgentSessionRows: () => [parent],
        reconciledSidebarZone: () => ({
          entries: pins.map(({ key }) => ({
            type: "session" as const,
            key,
            ...(key.startsWith("list") ? {} : { rail: true as const }),
          })),
          sessionRows: new Map(pins.map((row) => [row.key, row])),
        }),
      }),
    ).toBe(6);

    const homes: Record<string, { key: string; metadataVisible: boolean }> = {
      main: { key: "home", metadataVisible: true },
      shared: { key: "home", metadataVisible: true },
      listed: { key: "parent", metadataVisible: true },
      hidden: { key: "hidden", metadataVisible: false },
    };
    const home: Partial<UnreadSessionsSource> = {
      // SAFETY: The reporter only passes the main row through to projectHomeSession.
      mainSessionRow: (id) => (homes[id] ?? null) as unknown as GatewaySessionRow | null,
      projectHomeSession: (_row, id) => ({ ...homes[id]!, unread: true, children: [] }),
    };
    expect(await count(home)).toBe(1);
    expect(
      await count({
        ...home,
        rosterSessionSource: { agentIds: ["main", "shared", "listed", "hidden", "absent"] },
        selectedAgentSessionRows: () => [unreadRow("parent", { unread: false })],
      }),
    ).toBe(1);
  });

  it("counts only in the window that owns the badge and follows a change of owner", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    Reflect.deleteProperty(window, BADGE);
    const context = reportingContext(connectedStore().gateway);
    cleanups.push(startNativeGatewayHealthReporting(context));
    const readRows = vi.fn(() => [unreadRow("one")]);
    const synchronize = vi.fn();
    const lists: SessionListScope[] = [{ agentId: "main" }, { agentId: "main", limit: 100 }];
    const stopList = vi.fn();
    const subscribeList = vi.fn(() => stopList);
    context.sessions.subscribeList = subscribeList;
    const background = vi.fn();
    context.sessions.setBackgroundLists = background;
    const setRosterBackground = vi.fn();
    const source = unreadSource({
      selectedAgentSessionRows: readRows,
      sessionData: { synchronize, rowListQueries: lists, setRosterBackground },
    });
    const setOwner = async (owner: boolean) => {
      Reflect.set(window, BADGE, owner);
      window.dispatchEvent(new Event("openclaw:native-unread-badge-changed"));
      await Promise.resolve();
    };
    context.unreadBadge?.report(source);
    await Promise.resolve();
    expect(context.unreadBadge?.active).toBe(false);
    expect(readRows).not.toHaveBeenCalled();
    expect(subscribeList).not.toHaveBeenCalled();
    await setOwner(true);
    expect(context.unreadBadge?.active).toBe(true);
    expect(synchronize).toHaveBeenCalled();
    expect(unread()).toBe(1);
    lists.push({ spawnedBy: "agent:main:parent" });
    context.unreadBadge?.report(source);
    await Promise.resolve();
    expect(subscribeList).toHaveBeenCalledExactlyOnceWith(
      { agentId: "main" },
      expect.any(Function),
    );
    expect(stopList).not.toHaveBeenCalled();
    expect(background).toHaveBeenLastCalledWith(lists);
    expect(setRosterBackground).toHaveBeenLastCalledWith(true);
    expect(background.mock.invocationCallOrder[0]).toBeLessThan(
      setRosterBackground.mock.invocationCallOrder[0]!,
    );
    await setOwner(false);
    expect(setRosterBackground).toHaveBeenLastCalledWith(false);
    expect(unread()).toBeUndefined();
    expect(stopList).toHaveBeenCalledOnce();
    expect(background).toHaveBeenLastCalledWith([]);
  });

  it("counts catalog conversations while Sessions has never been opened", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { gateway } = connectedStore();
    const context = reportingContext(gateway);
    cleanups.push(startNativeGatewayHealthReporting(context));
    const rows = new Map<string, SidebarRecentSession>();
    const load = vi.fn(async () => {
      rows.set("catalog", unreadRow("catalog"));
    });
    const source = unreadSource({
      visibleSessionCatalogs: () => [{}],
      catalogSessionRows: () => rows,
      catalogRendererImport: { load },
    });
    context.unreadBadge?.report(source);
    await vi.waitFor(() => expect(unread()).toBe(1));
    context.unreadBadge?.report(source);
    await Promise.resolve();
    expect(load).toHaveBeenCalledOnce();
  });

  it.each(["visible", "hidden"] as const)(
    "wakes the Dock only for distinct totals on a live connection (%s window)",
    async (visibility) => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
      const { gateway, current } = connectedStore();
      const context = reportingContext(gateway);
      const stop = startNativeGatewayHealthReporting(context);
      cleanups.push(stop);
      const events = vi.fn();
      window.addEventListener(EVENT, events);
      cleanups.push(() => window.removeEventListener(EVENT, events));
      const readRows = vi.fn();
      const source = unreadSource({ selectedAgentSessionRows: readRows });
      const settle = () =>
        visibility === "hidden"
          ? Promise.resolve()
          : new Promise((resolve) => {
              requestAnimationFrame(resolve);
            });
      const report = async (count: number) => {
        readRows.mockClear();
        readRows.mockReturnValue(Array.from({ length: count }, (_, i) => unreadRow(`${i}`)));
        context.unreadBadge?.report(source);
        context.unreadBadge?.report(source);
        await settle();
      };
      await report(2);
      expect(readRows).toHaveBeenCalledOnce();
      gateway.setSessionKey("agent:main:another");
      await report(2);
      expect(events).toHaveBeenCalledOnce();
      expect(unread()).toBe(2);
      await report(0);
      expect(unread()).toBeUndefined();
      await report(1);
      expect(unread()).toBe(1);
      current().testOptions.onClose?.({ code: 1006, reason: "lost", willRetry: true });
      await report(5);
      expect(unread()).toBeUndefined();
      current().testOptions.onHello?.(GATEWAY_STORE_TEST_HELLO);
      expect(unread()).toBeUndefined();
      context.unreadBadge?.report(source);
      stop();
      await settle();
      expect(context.unreadBadge).toBeUndefined();
      expect(Reflect.get(window, HEALTH).health).toBe("unknown");
      expect(unread()).toBeUndefined();
    },
  );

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
