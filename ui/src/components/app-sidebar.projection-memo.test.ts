/* @vitest-environment jsdom */

import { beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { makeBootRoster } from "../app/bootstrap.test-support.ts";
import { startNativeGatewayHealthReporting } from "../app/native-gateway-health.runtime.ts";
import type { ApplicationOverlaySnapshot } from "../app/overlays-types.ts";
import * as sessionRename from "../lib/session-rename.ts";
import { projectSessionGroupId } from "../lib/sessions/grouping.ts";
import { captureBootRoster } from "../lib/sessions/session-boot-roster.ts";
import * as sessionKeys from "../lib/sessions/session-key.ts";
import { admitSidebarBootScope } from "../pages/chat/session-snapshot-prewarm.ts";
import { SessionSnapshotStore } from "../pages/chat/session-snapshot-store.ts";
import {
  mountRoster,
  session as rosterHome,
  settleRoster,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  catalogPage,
  createContext,
  createGatewayHarness,
  createSidebarElement,
  createSessionsHarness,
  mountSidebarContext,
} from "../test-helpers/app-sidebar.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { settleLitElement } from "../test-helpers/lit-settle.ts";
import { sidebarBootSnapshot } from "../test-helpers/sidebar-boot-snapshot.test-support.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import * as sidebarAgentSessionRows from "./app-sidebar-agent-session-rows.ts";
import { readSidebarBrandPresentation } from "./app-sidebar-render.tsx";
import { memoizedSidebarCatalogRows } from "./app-sidebar-session-catalog-row.ts";
import { projectSidebarSessionCatalogs } from "./app-sidebar-session-catalogs.ts";
import { findSidebarSessionInTree } from "./app-sidebar-session-navigation-logic.ts";
import type { AppSidebarSessionNavigationElement } from "./app-sidebar-session-navigation.ts";
import * as sessionParent from "./app-sidebar-session-parent.ts";
import { SidebarSessionProjection } from "./app-sidebar-session-projection.ts";
import { SidebarSessionTree } from "./app-sidebar-session-tree.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { getAppSidebarOwner } from "./app-sidebar.tsx";
import * as sessionLeadingIndicator from "./session-leading-indicator.ts";
import { setSessionsGrouping } from "./session-organizer-menu.runtime.ts";
import {
  sidebarInitialChildLoading,
  SidebarProjectionMemo,
  SidebarSessionRowProjection,
} from "./sidebar-projection-cache.ts";
import { removeSidebarSnapshotSession } from "./sidebar-snapshot-data.ts";
import type { SidebarSnapshotModel } from "./sidebar-snapshot-model.ts";
import { snapshotSessions } from "./sidebar-snapshot-model.ts";

type Sidebar = AppSidebarSessionNavigationElement & HTMLElement;

const key = (name: string) => `agent:main:${name}`;
const ada = { type: "human" as const, id: "ada", label: "Ada" };
const bob = { type: "human" as const, id: "bob", label: "Bob" };
let projectRows: MockInstance<typeof sidebarAgentSessionRows.projectSidebarAgentSessionRows>;

beforeEach(() => {
  projectRows = vi.spyOn(sidebarAgentSessionRows, "projectSidebarAgentSessionRows");
});

it("retains independent initial-loading projections across interleaved readers", () => {
  const loading = new Set(["parent-a", "parent-b"]);
  const loadedA = new Set(["parent-a"]);
  const loadedB = new Set(["parent-b"]);
  const read = (loaded: ReadonlySet<string>) =>
    sidebarInitialChildLoading({
      loadingChildSessionKeys: loading,
      loadedChildSessionKeys: loaded,
    });
  const iterations = vi.spyOn(loading, Symbol.iterator);
  const first = read(loadedA);
  const second = read(loadedB);
  expect([...first]).toEqual(["parent-b"]);
  expect([...second]).toEqual(["parent-a"]);
  iterations.mockClear();
  expect(read(loadedA)).toBe(first);
  expect(read(loadedB)).toBe(second);
  expect(iterations).not.toHaveBeenCalled();
  expect([...read(new Set(["parent-a", "parent-b"]))]).toEqual([]);
  expect([...read(new Set())]).toEqual(["parent-a", "parent-b"]);
});

const session = (name: string, fields: Partial<GatewaySessionRow> = {}): GatewaySessionRow => ({
  key: key(name),
  sessionId: `session-${name}`,
  kind: "direct",
  label: name,
  updatedAt: 1,
  createdAt: 1,
  owner: { actor: ada },
  ...fields,
});

const createQuestionClient = () => createTestGatewayClient(vi.fn(async () => ({ questions: [] })));

function startBadgeReporting(
  context: Parameters<typeof startNativeGatewayHealthReporting>[0],
): () => void {
  Reflect.set(window, "__OPENCLAW_NATIVE_UNREAD_BADGE__", true);
  const stop = startNativeGatewayHealthReporting(context);
  return () => {
    stop();
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_UNREAD_BADGE__");
  };
}

async function mount(
  rows: GatewaySessionRow[],
  prepare?: (context: ReturnType<typeof createContext>) => void,
) {
  const sessions = createSessionsHarness("main", []);
  const publish = (next: GatewaySessionRow[]) =>
    sessions.publishList({
      result: {
        ...sessions.sessions.state.result!,
        sessions: next,
        count: next.length,
        owners: structuredClone([ada, bob]),
      },
    });
  publish(rows);
  const gateway = createGatewayHarness(createQuestionClient());
  const context = createContext(
    gateway.gateway,
    sessions.sessions,
    makeBootRoster({ agents: [{ id: "main" }, { id: "work" }] }),
  );
  prepare?.(context);
  const overlayListeners = new Set<(snapshot: ApplicationOverlaySnapshot) => void>();
  context.overlays.subscribe = (listener) => {
    overlayListeners.add(listener);
    return () => overlayListeners.delete(listener);
  };
  const mounted = await mountSidebarContext(context);
  const sidebar = mounted.sidebar as unknown as Sidebar;
  sidebar.sidebarAgentsMode = "chip";
  await settleLitElement(sidebar);
  const row = (sessionKey: string) => sidebar.querySelector(`[data-session-key="${sessionKey}"]`);
  return {
    ...mounted,
    sidebar,
    sessions,
    gateway,
    row,
    publish,
    publishApprovals: (approvalQueue: ApplicationOverlaySnapshot["approvalQueue"]) => {
      context.overlays.snapshot.approvalQueue = approvalQueue;
      for (const listener of overlayListeners) {
        listener(context.overlays.snapshot);
      }
    },
  };
}

async function update(sidebar: Sidebar, change: (() => void) | Partial<Sidebar>) {
  if (typeof change === "function") {
    change();
  } else {
    Object.assign(sidebar, change);
  }
  if (vi.isFakeTimers()) {
    vi.advanceTimersToNextFrame();
  }
  await settleLitElement(sidebar);
}

it("skips live row scans until a linked catalog thread is visible", async () => {
  const target = session("linked");
  const { sidebar } = await mount([target]);
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  const memo = new SidebarProjectionMemo<ReturnType<typeof owner.catalogSessionRows>>();
  const { catalogs } = catalogPage([
    { threadId: "native", name: "Native" },
    { threadId: "linked", name: "Linked", sessionKey: target.key },
  ]);
  const rows = owner.sessionData.sessionsResult!.sessions;
  const filtered = projectSidebarSessionCatalogs(catalogs, null, rows, () => true);
  const visible = projectSidebarSessionCatalogs(catalogs, null, rows);
  owner.getSessionNavigationState();
  const scans = vi.spyOn(rows, Symbol.iterator);
  onTestFinished(() => scans.mockRestore());

  const empty = memoizedSidebarCatalogRows(memo, owner, filtered);
  expect(empty.size).toBe(0);
  expect(memoizedSidebarCatalogRows(memo, owner, filtered)).toBe(empty);
  expect(scans).not.toHaveBeenCalled();

  expect([...memoizedSidebarCatalogRows(memo, owner, visible).keys()]).toEqual([target.key]);
  expect(memoizedSidebarCatalogRows(memo, owner, filtered).size).toBe(0);
});

it("shares visibility for consecutive linked threads within one catalog projection", async () => {
  const linked = [
    session("first"),
    session("second"),
    session("third", { key: "agent:work:third" }),
    session("fourth", { key: "agent:work:fourth" }),
    session("last"),
  ];
  const other = session("unlinked");
  const { sidebar, sessions } = await mount([...linked, other]);
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  owner.sessionData.sessionsAgentId = null;
  const { catalogs } = catalogPage(
    linked.map(({ key: sessionKey }) => ({ threadId: sessionKey, name: sessionKey, sessionKey })),
  );
  const visible = projectSidebarSessionCatalogs(catalogs, null, linked);
  const memo = new SidebarProjectionMemo<ReturnType<typeof owner.catalogSessionRows>>();
  owner.getSessionNavigationState();
  const checks = vi.spyOn(sessions.sessions, "deletionState");
  const agents = () =>
    checks.mock.calls.flatMap(([id, agent]) => (id === other.key ? [agent] : []));

  const rows = memoizedSidebarCatalogRows(memo, owner, visible);
  expect([...rows.keys()]).toEqual(linked.map((row) => row.key));
  expect(memoizedSidebarCatalogRows(memo, owner, visible)).toBe(rows);
  expect(agents()).toEqual(["main", "work", "main"]);

  checks.mockClear();
  const refreshed = memoizedSidebarCatalogRows(memo, owner, [...visible]);
  expect([...refreshed.keys()]).toEqual([...rows.keys()]);
  expect(agents()).toEqual(["main", "work", "main"]);
});

it("reuses live roster IDs while admitting restored cards separately", async () => {
  const { sidebar } = await mountRoster();
  sidebar.sidebarAgentsMode = "roster";
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  await settleRoster(sidebar);
  await vi.waitFor(() => expect(owner.sessionData.rosterSnapshot?.membershipReady).toBe(true));
  const roster = owner.sessionData.rosterSnapshot!;
  const readId = vi.fn((id: string) => id);
  const cards = roster.cards.map((card) => ({
    ...card,
    get id() {
      return readId(card.id);
    },
  }));
  vi.spyOn(owner.sessionData, "rosterSnapshot", "get").mockReturnValue({ ...roster, cards });
  const live = owner.rosterSessionSource!;
  expect(live.agentIds).toEqual(["main", "recent", "working"]);
  const membership = vi.spyOn(live.collapsedAgentIds, "has");
  expect(owner.rosterSessionSource).toBe(live);
  expect(readId).not.toHaveBeenCalled();
  expect(membership).not.toHaveBeenCalled();

  owner.sidebarSnapshot = sidebarBootSnapshot(null);
  expect(owner.rosterSessionSource?.collapsedAgentIds.size).toBe(0);
  expect(owner.rosterSessionSource?.agentIds).toBe(live.agentIds);
  sidebar.navigationVisible = false;
  owner.sidebarSnapshot = null;
  expect(owner.rosterSessionSource?.collapsedAgentIds.size).toBe(0);
  sidebar.navigationVisible = true;
  expect(owner.rosterSessionSource?.collapsedAgentIds).toEqual(new Set(live.agentIds));
});

it("retains membership across reorders and drops agents replaced by duplicate cards", async () => {
  const { sidebar } = await mountRoster();
  sidebar.sidebarAgentsMode = "roster";
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  await settleRoster(sidebar);
  await vi.waitFor(() => expect(owner.sessionData.rosterSnapshot?.membershipReady).toBe(true));
  const live = owner.rosterSessionSource!;
  const reversed = live.agentIds.toReversed();
  const cards = reversed.map((id) => ({ id, name: id, mainKey: `agent:${id}:main` }));
  owner.sidebarSnapshot = { ...sidebarBootSnapshot(null), cards };
  expect(owner.rosterSessionSource).toBe(live);

  cards[0] = cards[1]!;
  expect(owner.rosterSessionSource?.collapsedAgentIds).toEqual(new Set(["main", "recent"]));
  owner.sidebarSnapshot = null;
  expect(owner.rosterSessionSource?.collapsedAgentIds).toEqual(new Set(live.agentIds));
});

it("reads one unread snapshot per chip scan and falls back only when missing", async () => {
  const { sidebar } = await mount([
    session("reply", { key: "agent:work:reply", agentId: "work", unread: true }),
  ]);
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  owner.sessionData.sessionsAgentId = null;
  const agents = [{ id: "MAIN" }, { id: "other" }, { id: "WORK" }];
  const snapshot = vi.spyOn(owner.sessionData, "chipUnreadAgentIds", "get");
  expect(owner.otherAgentsHaveUnread([{ id: "MAIN" }])).toBe(false);
  expect(snapshot).not.toHaveBeenCalled();

  const check = (ids: string[] | undefined, expected: boolean) => {
    snapshot.mockClear().mockReturnValue(ids);
    expect(owner.otherAgentsHaveUnread(agents)).toBe(expected);
    expect(snapshot).toHaveBeenCalledTimes(1);
  };
  check(undefined, true);
  check([], false);
  check(["main", "unlisted"], false);
  check(["work"], true);
  check(undefined, true);
});

it("reveals the live roster scope without resolving chip identities", async () => {
  const { sidebar } = await mountRoster();
  sidebar.sidebarAgentsMode = "roster";
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  owner.sidebarMenus.toggleAgentMenu(sidebar.hostElement);
  await settleRoster(sidebar);
  const menu = sidebar.querySelector<HTMLElement>(".sidebar-agent-menu")!;
  const all = vi.fn();
  const working = vi.fn();
  menu.querySelector<HTMLElement>('[data-value="scope:all"]')!.scrollIntoView = all;
  menu.querySelector<HTMLElement>('[data-value="agent:working"]')!.scrollIntoView = working;
  const { agentIdentity, agents, agentSelection } = owner.sessionDataContext;
  const entries = vi.spyOn(agentIdentity, "entries");

  menu.dispatchEvent(new Event("overlay-after-show"));
  expect(all).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
  expect(entries).not.toHaveBeenCalled();

  agents.state.agentsList = makeBootRoster({
    agents: [{ id: "working" }, { id: "system", kind: "system" }],
  });
  agentSelection.set("working");
  menu.dispatchEvent(new Event("overlay-after-show"));
  expect(working).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
  owner.sidebarMenus.closeAgentMenu();
  await settleRoster(sidebar);
});

it("prefetches menu identities without reading the loaded identities", async () => {
  const { sidebar } = await mountRoster();
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  const { agentIdentity, agents } = owner.sessionDataContext;
  const entries = vi.spyOn(agentIdentity, "entries");
  const ensure = vi.spyOn(agentIdentity, "ensure");

  owner.sidebarMenus.toggleAgentMenu(sidebar.hostElement);
  expect(ensure).toHaveBeenCalledExactlyOnceWith(["main", "recent", "working"]);
  expect(entries).not.toHaveBeenCalled();

  agents.state.agentsList = makeBootRoster({ agents: [{ id: "work" }, { id: "main" }] });
  ensure.mockClear();
  owner.prepareRender();
  expect(ensure).toHaveBeenCalledExactlyOnceWith(["work", "main"]);
  expect(entries).not.toHaveBeenCalled();
  owner.sidebarMenus.closeAgentMenu();
  await settleRoster(sidebar);
});

it("shares one unread snapshot across the open agent menu and chip", async () => {
  const { sidebar, sessions } = await mount([session("ordinary")]);
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  owner.sessionData.sessionsAgentId = "main";
  const display = owner.activeChipAgent();
  const agents = [{ id: "MAIN" }, { id: "work" }, { id: "other" }];
  const chip = vi.spyOn(owner, "activeChipAgent").mockReturnValue({ ...display, agents });
  const snapshot = vi.spyOn(owner.sessionData, "chipUnreadAgentIds", "get");
  owner.sidebarMenus.toggleAgentMenu(sidebar.hostElement);
  const check = (ids: string[] | undefined, changed: boolean, reads = 1) => {
    snapshot.mockClear().mockReturnValue(ids);
    expect(owner.shouldPublishSessionData()).toBe(changed);
    expect(snapshot).toHaveBeenCalledTimes(reads);
  };
  check(["work"], true);
  check(["work"], false);
  check(["other"], true);
  check([], true);
  const rows = ["one", "two"].map((name) =>
    session(name, { key: `agent:work:${name}`, agentId: "work", unread: true }),
  );
  const work = { ...sessions.sessions.state.result!, sessions: rows, count: 2 };
  owner.sessionData.sessionResultsByAgent = { work };
  check(undefined, true);
  owner.sessionData.sessionResultsByAgent = {
    work: { ...work, sessions: rows.slice(1), count: 1 },
  };
  check(undefined, true);
  check(["work"], false);
  check([], true);
  chip.mockReturnValue({ ...display, agents: [] });
  check([], true, 0);
  check([], false, 0);
  owner.sidebarMenus.closeAgentMenu();
  await settleLitElement(sidebar);
});

it("skips chip resolution for the workspace brand and resumes it in chip mode", async () => {
  const { sidebar } = await mount([session("ordinary")]);
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  await update(sidebar, { sidebarAgentsMode: "roster" });
  const display = vi.spyOn(owner, "activeChipAgent");
  const workspace = readSidebarBrandPresentation(owner);
  expect(workspace.agentId).toBeUndefined();
  expect(workspace.name).toBe("OpenClaw");
  expect(display).not.toHaveBeenCalled();

  await update(sidebar, { sidebarAgentsMode: "chip" });
  display.mockClear();
  expect(readSidebarBrandPresentation(owner).agentId).toBe("main");
  expect(display).toHaveBeenCalledTimes(1);
});

it("reads display agents once for a chip or open menu and otherwise skips the lookup", async () => {
  const { sidebar } = await mount([session("ordinary")]);
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  const display = vi.spyOn(owner, "activeChipAgent");
  const identities = vi.spyOn(owner.sessionDataContext.agentIdentity, "entries");
  const replay = (reads: number) => {
    owner.shouldPublishSessionData();
    display.mockClear();
    expect(owner.shouldPublishSessionData()).toBe(false);
    expect(display).toHaveBeenCalledTimes(reads);
  };

  replay(1);
  await update(sidebar, { sidebarAgentsMode: "roster" });
  replay(0);
  owner.sidebarMenus.toggleAgentMenu(sidebar.hostElement);
  replay(1);
  identities.mockReturnValue([{ agentId: "work", name: "Work" }]);
  expect(owner.shouldPublishSessionData()).toBe(true);
  expect(owner.shouldPublishSessionData()).toBe(false);
  sidebar.sidebarAgentsMode = "chip";
  replay(1);
  owner.sidebarMenus.closeAgentMenu();
  await settleLitElement(sidebar);
});

it("shares one navigation read across roster Homes per publication", async () => {
  const { sidebar } = await mountRoster(undefined, [
    rosterHome("main", 1),
    rosterHome("working", 2),
  ]);
  sidebar.sidebarAgentsMode = "roster";
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  await settleRoster(sidebar);
  await vi.waitFor(() => expect(owner.mainSessionRow("working")?.agentId).toBe("working"));
  owner.shouldPublishSessionData();
  const homes = vi.spyOn(owner, "projectHomeSession");
  const navigation = vi.spyOn(owner, "getSessionNavigationState");

  expect(owner.shouldPublishSessionData()).toBe(false);
  expect(homes.mock.calls.map(([, id]) => id)).toEqual(["main", "working"]);
  const [first, last] = homes.mock.invocationCallOrder;
  expect(navigation.mock.invocationCallOrder.filter((n) => n > first! && n < last!)).toEqual([]);
});

it("filters main aliases without comparing each chat to every agent", async () => {
  const chat = session("visible");
  const work = session("other", { key: "agent:work:other" });
  const { sidebar } = await mount([
    session("home", { key: "main" }),
    chat,
    session("work-home", { key: "agent:WORK:MAIN" }),
    work,
  ]);
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  const navigationState = owner.getSessionNavigationState();
  const compare = vi.spyOn(sessionKeys, "areUiSessionKeysEquivalent");
  try {
    const projected = sidebarAgentSessionRows.projectSidebarAgentSessionRows({
      host: owner,
      navigationState,
      selected: "main",
      agentIds: ["main", "work"],
      result: owner.sessionData.sessionsResult,
      compareSessions: () => 0,
      resolveAttention: owner.resolveSessionAttention,
      route: { sessionKey: "", activeKey: null, stable: false },
      structure: { cache: new sidebarAgentSessionRows.SidebarAgentRowsStructure(), inputs: [] },
      tree: { cache: new SidebarSessionTree(), inputs: [] },
    });
    expect(projected.map((item) => item.key)).toEqual([chat.key, work.key]);
    expect(compare).not.toHaveBeenCalledWith(work.key, key("main"));
  } finally {
    compare.mockRestore();
  }
});

it("does not prepare unreachable worker keys for single-agent root promotion", async () => {
  const visible = session("visible");
  const worker = session("subagent:unreachable", {
    spawnedBy: key("archived-parent"),
    parentSessionKey: key("archived-parent"),
  });
  const { sidebar, row } = await mount([visible, worker]);
  expect(row(visible.key)?.textContent).toContain("visible");
  expect(row(worker.key)).toBeNull();
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  const navigationState = owner.getSessionNavigationState();
  const normalize = vi.spyOn(sessionKeys, "normalizeDefaultMainSessionAliasForUi");
  try {
    const projected = sidebarAgentSessionRows.projectSidebarAgentSessionRows({
      host: owner,
      navigationState,
      selected: "main",
      agentIds: ["main"],
      compareSessions: () => 0,
      resolveAttention: owner.resolveSessionAttention,
      route: { sessionKey: "", activeKey: null, stable: false },
      structure: { cache: new sidebarAgentSessionRows.SidebarAgentRowsStructure(), inputs: [] },
      tree: { cache: new SidebarSessionTree(), inputs: [] },
    });
    expect(projected.map((item) => item.key)).toEqual([visible.key]);
    expect(normalize.mock.calls.filter(([value]) => value === worker.key)).toHaveLength(0);
  } finally {
    normalize.mockRestore();
  }
});

async function advanceSidebarTime(sidebar: Sidebar, milliseconds: number) {
  await vi.advanceTimersByTimeAsync(milliseconds);
  await settleLitElement(sidebar);
}

async function restoreCachedRows(
  { sidebar, sessions }: Awaited<ReturnType<typeof mount>>,
  rows: GatewaySessionRow[],
  section: Omit<SidebarSnapshotModel["sections"][number], "id" | "rows" | "renderHeader">,
  grouping?: SidebarSnapshotModel["grouping"],
  id: "ungrouped" | "work" = "ungrouped",
) {
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  vi.spyOn(owner, "sidebarSnapshotSettled").mockReturnValue(false);
  const navigation = sidebar.getSessionNavigationState();
  owner.restoreSidebarSnapshot({
    ...sidebarBootSnapshot(captureBootRoster(sessions.sessions.state)),
    mode: "chip",
    grouping,
    sections: [
      {
        id,
        work: id === "work",
        rows: snapshotSessions(rows.map((row) => navigation.toSidebarSession(row))),
        renderHeader: false,
        ...section,
      },
    ],
  });
  owner.invalidate();
  await settleLitElement(sidebar);
  return owner;
}

describe("sidebar projection memo", () => {
  it("switches between listed sessions with one shared zone build and no projection or row-key work", async () => {
    const rows = Array.from({ length: 40 }, (_, index) =>
      session(`row-${index}`, { updatedAt: 100 - index }),
    );
    const { sidebar, row } = await mount(rows);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    await update(sidebar, { activeRouteId: "chat", sessionKey: key("row-0") });
    const readAll = () => {
      const navigation = sidebar.getSessionNavigationState();
      sidebar.zonedVisibleSections(sidebar.selectedAgentSessionRows(navigation));
      sidebar.sessionProjection.visibleTree(sidebar.visibleSessionRowsInOrder(), sidebar);
      sidebar.childSessionParents();
      sidebar.readSessionPullRequestRows();
    };
    readAll();
    const sections = vi.spyOn(sidebar.sessionProjection, "project");
    const zones = vi.spyOn(owner, "reconciledSidebarZone");
    const parses = vi.spyOn(sessionKeys, "parseAgentSessionKey");
    // Row flag lookups by key: only the rows leaving and entering the route read theirs.
    const flagReads: string[] = [];
    const flags = owner.routeFlags;
    owner.routeFlags = new Proxy(flags, {
      get(target, property) {
        if (typeof property === "string") {
          flagReads.push(property);
        }
        return Reflect.get(target, property);
      },
    });
    onTestFinished(() => {
      owner.routeFlags = flags;
    });
    const changed = new Set<string>();
    const collect = (records: MutationRecord[]) => {
      for (const record of records) {
        const target =
          record.target instanceof Element ? record.target : record.target.parentElement;
        const owned = target?.closest("[data-session-key]")?.getAttribute("data-session-key");
        if (owned) {
          changed.add(owned);
        }
      }
    };
    const observer = new MutationObserver(collect);
    observer.observe(sidebar.hostElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    onTestFinished(() => observer.disconnect());
    for (const [from, to] of [
      ["row-0", "row-5"],
      ["row-5", "row-1"],
    ] as const) {
      projectRows.mockClear();
      sections.mockClear();
      zones.mockClear();
      parses.mockClear();
      flagReads.length = 0;
      changed.clear();
      // The shell clears the key while the destination route loads, then sets it.
      await update(sidebar, { sessionKey: "" });
      readAll();
      expect(sidebar.hostElement.querySelector("[aria-current=page]")).toBeNull();
      await update(sidebar, { sessionKey: key(to) });
      readAll();
      await waitForSolid(() =>
        expect(row(key(to))?.querySelector("[aria-current=page]") ?? null).not.toBeNull(),
      );
      collect(observer.takeRecords());
      expect(projectRows).not.toHaveBeenCalled();
      expect(sections).not.toHaveBeenCalled();
      // One shared zone build per route change; it finds the zone unchanged, so no reader reruns.
      expect(zones.mock.calls.length).toBeLessThanOrEqual(2);
      // The route key itself is resolved once; no listed row's key is parsed.
      expect(parses.mock.calls.filter(([value]) => value !== key(to))).toEqual([]);
      expect([...changed].toSorted()).toEqual([key(from), key(to)].toSorted());
      expect(new Set(flagReads)).toEqual(new Set([key(from), key(to)]));
      expect(row(key(to))?.querySelector("[aria-current=page]") ?? null).not.toBeNull();
      expect(row(key(from))?.querySelector("[aria-current=page]")).toBeNull();
    }
  });

  it("does not reclassify the held roster when selecting another visible root", async () => {
    const first = session("first-root", { updatedAt: 3 });
    const second = session("second-root", { updatedAt: 2 });
    const worker = session("subagent:hidden-worker");
    const { sidebar, publish } = await mount([first, second, worker]);
    await update(sidebar, { activeRouteId: "chat", sessionKey: first.key });
    const classify = vi.spyOn(sessionKeys, "isSubagentSessionKey");
    try {
      for (const selected of [second, first]) {
        sidebar.sessionKey = selected.key;
        const navigation = sidebar.getSessionNavigationState();
        expect(sidebar.sidebarRouteSelection().activeKey).toBe(selected.key);
        expect(navigation.visibleSessionRows.map((row) => row.key)).toEqual([
          first.key,
          second.key,
        ]);
      }
      expect(classify.mock.calls.filter(([value]) => value === worker.key)).toHaveLength(0);

      sidebar.sessionKey = worker.key;
      expect(
        sidebar.getSessionNavigationState().visibleSessionRows.map((row) => row.key),
      ).toContain(worker.key);
      sidebar.sessionKey = first.key;
      expect(
        sidebar.getSessionNavigationState().visibleSessionRows.map((row) => row.key),
      ).not.toContain(worker.key);
      classify.mockClear();
      publish([first, { ...second, archived: true }, worker]);
      await settleLitElement(sidebar);
      expect(sidebar.getSessionNavigationState().visibleSessionRows.map((row) => row.key)).toEqual([
        first.key,
      ]);
      expect(classify.mock.calls.some(([value]) => value === worker.key)).toBe(true);
    } finally {
      classify.mockRestore();
    }
  });

  it("skips unpinned publication indexes while keeping hidden owner changes live", async () => {
    const target = session("ordinary");
    const { sidebar } = await mount([target]);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const reconcile = vi.spyOn(owner, "reconciledSidebarZone");
    owner.shouldPublishSessionData();
    expect(owner.shouldPublishSessionData()).toBe(false);
    expect(reconcile).not.toHaveBeenCalled();

    await update(sidebar, { navigationView: "online" });
    owner.shouldPublishSessionData();
    sidebar.sidebarEntries = [`session-rail:${target.key}`];
    expect(owner.shouldPublishSessionData()).toBe(true);
    expect(owner.shouldPublishSessionData()).toBe(false);
    sidebar.sidebarEntries = [];
    reconcile.mockClear();
    expect(owner.shouldPublishSessionData()).toBe(true);
    expect(owner.shouldPublishSessionData()).toBe(false);
    owner.sessionData.sessionsResult = { ...owner.sessionData.sessionsResult!, owners: [ada] };
    expect(owner.shouldPublishSessionData()).toBe(true);
    expect(owner.shouldPublishSessionData()).toBe(false);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("skips pin reconciliation for live rows without session shortcuts", async () => {
    const target = session("ordinary");
    const { sidebar } = await mount([target]);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const reconcile = vi.spyOn(owner, "reconciledSidebarZone");
    const rows = owner.visibleSessionRowsInOrder();
    expect(rows.map((row) => row.key)).toEqual([target.key]);
    rows.pop();
    expect(owner.visibleSessionRowsInOrder()).toHaveLength(1);
    expect(reconcile).not.toHaveBeenCalled();

    const pin = owner.getSessionNavigationState().toSidebarSession(target);
    owner.sidebarSnapshot = {
      ...sidebarBootSnapshot(null),
      entries: [`session:${target.key}`],
      pinnedSessions: snapshotSessions([pin]),
    };
    expect(owner.visibleSessionRowsInOrder().map((row) => row.key)).toEqual([target.key]);
    owner.sidebarSnapshot = null;
  });

  it("indexes each visible row once before merging saved pins", async () => {
    const pin = session("visible");
    const other = session("ordinary");
    const offPage = session("off-page");
    const { sidebar } = await mount([pin, other, offPage]);
    await update(sidebar, {
      sidebarEntries: [`session:${pin.key}`, `session-rail:${pin.key}`, `session:${offPage.key}`],
    });
    const navigation = sidebar.getSessionNavigationState();
    const first = navigation.toSidebarSession(pin);
    const last = { ...first, label: "latest" };
    const read = vi.fn(() => other.key);
    const ordinary = {
      ...navigation.toSidebarSession(other),
      get key() {
        return read();
      },
    };
    const zone = sidebar.reconciledSidebarZone([first, ordinary, last]);

    expect(read).toHaveBeenCalledTimes(1);
    expect([...zone.sessionRows.keys()]).toEqual([pin.key, other.key, offPage.key]);
    expect(zone.sessionRows.get(pin.key)).toBe(last);
    expect(zone.entries).toEqual([
      { type: "session", key: pin.key },
      { type: "session", key: pin.key, rail: true },
      { type: "session", key: offPage.key },
    ]);
  });

  it("shares roster visibility across repeated saved-pin consumers", async () => {
    const pins = [session("first-pin"), session("second-pin"), session("third-pin")];
    const other = session("not-pinned");
    const { sidebar, sessions } = await mount([...pins, other]);
    await update(sidebar, { sidebarEntries: pins.map((pin) => `session:${pin.key}`) });
    const visibility = vi.spyOn(sessions.sessions, "archiveVisibility");

    for (let consumer = 0; consumer < 3; consumer++) {
      const zone = sidebar.reconciledSidebarZone([]);
      expect(pins.map((pin) => zone.sessionRows.get(pin.key)?.label)).toEqual(
        pins.map((pin) => pin.label),
      );
    }
    expect(visibility.mock.calls.filter(([sessionKey]) => sessionKey === other.key)).toHaveLength(
      1,
    );
  });

  it("marks the destination after leaving an unlisted session through a loading route", async () => {
    const rows = [session("listed"), session("other")];
    const { sidebar, row } = await mount(rows);
    const unlisted = "agent:main:dashboard:unlisted";
    await update(sidebar, { activeRouteId: "chat", sessionKey: unlisted });
    await update(sidebar, { sessionKey: "" });
    await update(sidebar, { sessionKey: rows[0]!.key });
    await waitForSolid(() =>
      expect(row(rows[0]!.key)?.querySelector("[aria-current=page]") ?? null).not.toBeNull(),
    );
    expect(sidebar.getSessionNavigationState().routeOnlyRow).toBeUndefined();
    expect(row(unlisted)).toBeNull();
  });

  it("drops a hidden row opened directly once its route loads another session", async () => {
    const job = session("cron:weekly");
    const rows = [job, session("listed"), session("other")];
    const { sidebar, row } = await mount(rows);
    await update(sidebar, { activeRouteId: "chat", sessionKey: job.key });
    expect(row(job.key)).not.toBeNull();
    await update(sidebar, { sessionKey: "" });
    await update(sidebar, { sessionKey: rows[1]!.key });
    await waitForSolid(() =>
      expect(row(rows[1]!.key)?.querySelector("[aria-current=page]") ?? null).not.toBeNull(),
    );
    expect(row(job.key)).toBeNull();
  });

  it("drops a hidden row opened directly when its route settles on a notice", async () => {
    const job = session("cron:weekly");
    const { sidebar, row } = await mount([job, session("listed")]);
    await update(sidebar, { activeRouteId: "chat", sessionKey: job.key });
    expect(row(job.key)).not.toBeNull();
    await update(sidebar, { sessionKey: "" });
    await waitForSolid(() => expect(row(job.key)).toBeNull());
  });

  it("keeps a listed session's rows while its route loads", async () => {
    const rows = [session("listed"), session("other")];
    const { sidebar, row } = await mount(rows);
    await update(sidebar, { activeRouteId: "chat", sessionKey: rows[0]!.key });
    const listed = row(rows[0]!.key);
    await update(sidebar, { sessionKey: "" });
    expect(row(rows[0]!.key)).toBe(listed);
    expect(sidebar.hostElement.querySelector("[aria-current=page]")).toBeNull();
  });

  it("drops a held job row when scheduled jobs are hidden while its route loads", async () => {
    const job = session("cron:weekly");
    const rows = [job, session("listed"), session("other")];
    const { sidebar, row } = await mount(rows);
    await update(sidebar, { sessionsShowCron: true });
    await update(sidebar, { activeRouteId: "chat", sessionKey: job.key });
    expect(row(job.key)).not.toBeNull();
    await update(sidebar, { sessionKey: "" });
    await update(sidebar, { sessionsShowCron: false });
    await update(sidebar, { sessionKey: rows[1]!.key });
    await waitForSolid(() =>
      expect(row(rows[1]!.key)?.querySelector("[aria-current=page]") ?? null).not.toBeNull(),
    );
    expect(row(job.key)).toBeNull();
  });

  it.each([false, true])(
    "restores the page window after leaving a row opened past it (through loading: %s)",
    async (throughLoading) => {
      const rows = Array.from({ length: 40 }, (_, index) =>
        session(`row-${index + 1}`, { updatedAt: 100 - index }),
      );
      const { sidebar, row } = await mount(rows);
      const owner = getAppSidebarOwner(sidebar.hostElement)!;
      setSessionsGrouping(owner.sessionOrganizer, "none");
      await update(sidebar, { activeRouteId: "chat", sessionKey: rows[39]!.key });
      await waitForSolid(() => expect(row(rows[39]!.key)).not.toBeNull());
      expect(row(rows[29]!.key)).toBeNull();
      if (throughLoading) {
        await update(sidebar, { sessionKey: "" });
      }
      await update(sidebar, { sessionKey: rows[0]!.key });
      await waitForSolid(() =>
        expect(row(rows[0]!.key)?.querySelector("[aria-current=page]") ?? null).not.toBeNull(),
      );
      expect(row(rows[29]!.key)).not.toBeNull();
      expect(row(rows[39]!.key)).not.toBeNull();
    },
  );

  it("keeps the All agents Dock count while Sessions is hidden", async () => {
    const { sidebar } = await mountRoster(undefined, undefined, undefined, [
      rosterHome("main", Date.now()),
      rosterHome("working", Date.now(), { unread: true }),
    ]);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const stop = startBadgeReporting(owner.sessionDataContext);
    onTestFinished(stop);
    sidebar.sidebarAgentsMode = "roster";
    await settleRoster(sidebar);
    const unread = () => Reflect.get(window, "__OPENCLAW_NATIVE_GATEWAY_HEALTH__").unreadSessions;
    await waitForSolid(() => expect(unread()).toBe(1));
    for (const hidden of [{ navigationView: "online" }, { navigationVisible: false }]) {
      Object.assign(sidebar, hidden);
      await settleRoster(sidebar);
      owner.sessionData.requestSessionDataUpdate();
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      expect(owner.sessionData.rosterSnapshot).toBeDefined();
      expect(unread()).toBe(1);
    }
    Reflect.set(window, "__OPENCLAW_NATIVE_UNREAD_BADGE__", false);
    window.dispatchEvent(new Event("openclaw:native-unread-badge-changed"));
    expect(owner.sessionData.rosterSnapshot).toBeUndefined();
  });

  it("updates the Dock for remote reads with the sessions panel hidden", async () => {
    const first = session("first", { unread: true });
    const second = session("second", { unread: true });
    let stop: (() => void) | undefined;
    onTestFinished(() => stop?.());
    const { sidebar, publish } = await mount([first, second], (context) => {
      stop = startBadgeReporting(context);
    });
    const unread = () => Reflect.get(window, "__OPENCLAW_NATIVE_GATEWAY_HEALTH__").unreadSessions;
    await waitForSolid(() => expect(unread()).toBe(2));
    await update(sidebar, { navigationView: "online" });
    const read = { ...first, unread: false };
    publish([read, second]);
    await waitForSolid(() => expect(unread()).toBe(1));
    await update(sidebar, { navigationVisible: false });
    publish([read, { ...second, unread: false }]);
    await waitForSolid(() => expect(unread()).toBeUndefined());
  });

  it("keeps the shared zone parked while navigation is hidden", async () => {
    const rows = [session("first"), session("second")];
    const { sidebar, publish } = await mount(rows);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    await update(sidebar, { activeRouteId: "chat", sessionKey: rows[0]!.key });
    const zones = vi.spyOn(owner, "reconciledSidebarZone");
    await update(sidebar, { navigationVisible: false });
    zones.mockClear();
    publish([{ ...rows[0]!, label: "Renamed" }, rows[1]!]);
    await update(sidebar, {});
    expect(zones).not.toHaveBeenCalled();
    await update(sidebar, { navigationVisible: true });
    await waitForSolid(() => expect(zones).toHaveBeenCalled());
  });

  it("reuses the forest when switching explicitly pinned system rows", async () => {
    const pins = ["first-pin", "second-pin"].map((name) =>
      session(name, { createdActor: { type: "system", id: "test-system" } }),
    );
    const { sidebar, row } = await mount([...pins, session("ordinary")]);
    await update(sidebar, { sidebarEntries: pins.map((pin) => `session:${pin.key}`) });
    await update(sidebar, { activeRouteId: "chat", sessionKey: pins[0]!.key });
    const references = vi.spyOn(sidebarAgentSessionRows, "projectSidebarSessionReference");
    projectRows.mockClear();
    await update(sidebar, { sessionKey: pins[1]!.key });
    expect(projectRows).not.toHaveBeenCalled();
    expect(
      references.mock.calls.filter(([input]) => pins.some((pin) => pin.key === input.row.key)),
    ).toHaveLength(0);
    expect(row(pins[0]!.key)?.querySelector("a")?.getAttribute("aria-current")).toBeNull();
    expect(row(pins[1]!.key)?.querySelector("a")?.getAttribute("aria-current")).toBe("page");
  });

  it("shows an open hidden automation run, hides it for its open child and shows it again, as a full pass would", async () => {
    const parent = session("cron:review:run:daily");
    const child = session("child", { parentSessionKey: parent.key, spawnedBy: parent.key });
    const other = session("other");
    const rows = [parent, child, other];
    const keys = (target: Sidebar) => {
      const flat = (node: SidebarRecentSession): unknown[] => [node.key, node.children.map(flat)];
      return target.selectedAgentSessionRows(target.getSessionNavigationState()).map(flat);
    };
    const open = (target: Sidebar, selected: GatewaySessionRow) => {
      const owner = getAppSidebarOwner(target.hostElement)!;
      owner.sessionData.activeSessionLineageRoot = parent;
      owner.sessionData.activeSessionLineageSelectedRow = selected;
      target.activeRouteId = "chat";
      target.sessionKey = selected.key;
    };
    // A fresh sidebar opened on the same chat is the full pass the result must equal.
    const fullPass = async (selected: GatewaySessionRow) => {
      const fresh = await mount(rows);
      await update(fresh.sidebar, () => {
        open(fresh.sidebar, selected);
        getAppSidebarOwner(fresh.sidebar.hostElement)!.invalidate();
      });
      return { keys: keys(fresh.sidebar), shown: fresh.row(parent.key) !== null };
    };
    const { sidebar, row } = await mount(rows);
    await update(sidebar, () => {
      open(sidebar, parent);
      getAppSidebarOwner(sidebar.hostElement)!.invalidate();
    });
    expect(row(parent.key)).not.toBeNull();

    // Only the selection changes from here on.
    for (const [selected, shown] of [
      [child, false],
      [parent, true],
      [child, false],
    ] as const) {
      await update(sidebar, () => open(sidebar, selected));
      expect(row(parent.key) !== null).toBe(shown);
      expect(row(selected.key)?.querySelector("a")?.getAttribute("aria-current")).toBe("page");
      expect({ keys: keys(sidebar), shown }).toEqual(await fullPass(selected));
    }
  });

  it("retires a hidden automation parent when leaving its selected child", async () => {
    const parent = session("cron:job");
    const child = session("child", { parentSessionKey: parent.key, spawnedBy: parent.key });
    const other = session("other");
    const { sidebar, row } = await mount([parent, child, other]);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    await update(sidebar, () => {
      owner.sessionData.activeSessionLineageRoot = parent;
      owner.sessionData.activeSessionLineageSelectedRow = child;
      sidebar.activeRouteId = "chat";
      sidebar.sessionKey = child.key;
      owner.invalidate();
    });
    expect(row(parent.key)).not.toBeNull();
    await update(sidebar, () => {
      owner.sessionData.activeSessionLineageRoot = null;
      owner.sessionData.activeSessionLineageSelectedRow = other;
      sidebar.sessionKey = other.key;
      owner.invalidate();
    });
    expect(row(parent.key)).toBeNull();
    expect(row(other.key)?.querySelector("a")?.getAttribute("aria-current")).toBe("page");
  });

  it("keeps a saved group collapsed when opening its top-level session", async () => {
    const storageKey = "openclaw:sidebar:sessions:collapsed-sections";
    const saved = JSON.stringify(["category:Alpha"]);
    localStorage.setItem(storageKey, saved);
    const current = session("alpha", { category: "Alpha" });
    const { sidebar } = await mount([current]);

    await update(sidebar, { activeRouteId: "chat", sessionKey: current.key });

    const group = sidebar.querySelector('[data-session-section="category:Alpha"]');
    expect(group).not.toBeNull();
    expect(
      group?.querySelector(".sidebar-session-group-toggle")?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(group?.querySelector(".sidebar-recent-session")).toBeNull();
    expect(localStorage.getItem(storageKey)).toBe(saved);
  });

  it("keeps a saved group collapsed when an older sidebar snapshot is restored", async () => {
    const storageKey = "openclaw:sidebar:sessions:collapsed-sections";
    const saved = JSON.stringify(["category:Alpha"]);
    localStorage.setItem(storageKey, saved);
    const { sidebar, sessions } = await mount([session("alpha", { category: "Alpha" })]);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const expanded = () =>
      sidebar
        .querySelector('[data-session-section="category:Alpha"] .sidebar-session-group-toggle')
        ?.getAttribute("aria-expanded");
    vi.spyOn(owner, "sidebarSnapshotSettled").mockReturnValue(false);

    owner.restoreSidebarSnapshot({
      ...sidebarBootSnapshot(captureBootRoster(sessions.sessions.state)),
      mode: "chip",
      grouping: "category",
      sections: [
        {
          id: "category:Alpha",
          category: "Alpha",
          rows: [],
          totalRowCount: 1,
          visibleRowCount: 1,
          visibleLimit: 15,
          collapsedVisibleRowCount: 1,
          renderHeader: true,
        },
      ],
    });
    owner.invalidate();
    await settleLitElement(sidebar);
    expect(owner.sidebarSnapshot).not.toBeNull();
    expect(expanded()).toBe("false");

    owner.releaseSidebarSnapshot();
    owner.invalidate();
    await settleLitElement(sidebar);
    expect(owner.sidebarSnapshot).toBeNull();
    expect(expanded()).toBe("false");
    expect(localStorage.getItem(storageKey)).toBe(saved);
  });

  async function restoreClosedSection(
    id: "category:Alpha" | "work",
    options: {
      visibleLimit?: number;
      selected?: number;
      attention?: number;
      nestedUnder?: number;
      savedOpen?: boolean;
    } = {},
  ) {
    const rows = Array.from({ length: 20 }, (_, index) =>
      session(`alpha-${String(index).padStart(2, "0")}`, { category: "Alpha" }),
    );
    const { sidebar, sessions } = await mount(rows);
    const result = sessions.sessions.state.result!;
    sessions.publishList({ result: { ...result, hasMore: true, nextOffset: 20 } });
    if (options.selected !== undefined) {
      await update(sidebar, { activeRouteId: "chat", sessionKey: rows[options.selected]!.key });
    }
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const navigation = sidebar.getSessionNavigationState();
    const saved = snapshotSessions(rows.map((row) => navigation.toSidebarSession(row)));
    if (options.attention !== undefined) {
      const row = saved[options.attention]!;
      saved[options.attention] = { ...row, state: { ...row.state, attention: "error" } };
    }
    if (options.nestedUnder !== undefined) {
      const [child] = snapshotSessions([navigation.toSidebarSession(session("nested"), true)]);
      saved[options.nestedUnder] = { ...saved[options.nestedUnder]!, children: [child!] };
    }
    vi.spyOn(owner, "sidebarSnapshotSettled").mockReturnValue(false);
    owner.restoreSidebarSnapshot({
      ...sidebarBootSnapshot(captureBootRoster(sessions.sessions.state)),
      mode: "chip",
      grouping: "category",
      sections: [
        {
          id,
          ...(id === "work" ? { work: true } : { category: "Alpha" }),
          rows: saved,
          totalRowCount: 20,
          visibleRowCount: options.savedOpen ? 20 : 0,
          visibleLimit: options.visibleLimit ?? 15,
          collapsedVisibleRowCount: 15,
          renderHeader: true,
        },
      ],
    });
    owner.invalidate();
    await settleLitElement(sidebar);
    const group = sidebar.querySelector(`[data-session-section="${id}"]`)!;
    return {
      sidebar,
      owner,
      group,
      keys: rows.map((row) => row.key),
      shown: () =>
        [...group.querySelectorAll("[data-session-key]")].map((row) =>
          row.getAttribute("data-session-key"),
        ),
      pageButton: () =>
        vi.waitFor(() => {
          const button = group.querySelector<HTMLButtonElement>(
            ".sidebar-session-pagination__button",
          );
          expect(button).not.toBeNull();
          return button!;
        }),
    };
  }

  it("pages a snapshot group saved closed only once it is open", async () => {
    localStorage.setItem(
      "openclaw:sidebar:sessions:collapsed-sections",
      JSON.stringify(["category:Alpha"]),
    );
    const { sidebar, owner, group, keys, shown, pageButton } = await restoreClosedSection(
      "category:Alpha",
      { selected: 19, attention: 17 },
    );
    expect(shown()).toEqual([]);
    expect(group.querySelector(".sidebar-session-group-attention")).not.toBeNull();

    group.querySelector<HTMLButtonElement>(".sidebar-session-group-toggle")!.click();
    await settleLitElement(sidebar);
    expect(shown()).toEqual([...keys.slice(0, 14), keys[19]]);

    (await pageButton()).click();
    owner.releaseSidebarSnapshot();
    owner.invalidate();
    await vi.waitFor(() => expect(shown()).toHaveLength(20));
  });

  it("shows an off-page chat in a reopened snapshot group once it is selected", async () => {
    const { sidebar, owner, keys, shown } = await restoreClosedSection("category:Alpha", {
      selected: 0,
    });
    const visibleRows = () => owner.zonedVisibleSections([]).visibleRows;
    expect(shown()).toEqual(keys.slice(0, 15));
    const firstPage = visibleRows();

    await update(sidebar, { sessionKey: keys[1]! });
    expect(visibleRows()).toBe(firstPage);

    await update(sidebar, { sessionKey: keys[19]! });
    expect(shown()).toEqual([...keys.slice(0, 15), keys[19]]);
    expect(visibleRows()[0]).toBe(firstPage[0]);
    const routedPage = visibleRows();

    await update(sidebar, { sessionKey: keys[1]! });
    expect(visibleRows()).toBe(routedPage);
  });

  it("keeps the last chat of a cached page on screen across a visit outside the page", async () => {
    const { sidebar, keys, shown, pageButton } = await restoreClosedSection("category:Alpha", {
      selected: 14,
    });
    for (const selected of [19, 14]) {
      await update(sidebar, { sessionKey: keys[selected]! });
      expect(shown()).toEqual([...keys.slice(0, 15), keys[19]]);
    }
    await pageButton();
    for (let repeat = 0; repeat < 2; repeat++) {
      await update(sidebar, { sessionKey: keys[19]! });
      await update(sidebar, { sessionKey: keys[14]! });
      expect(shown()).toHaveLength(16);
      sidebar.querySelector<HTMLButtonElement>('button[aria-label="Collapse"]')!.click();
      await settleLitElement(sidebar);
      expect(shown()).toEqual(keys.slice(0, 15));
    }
  });

  it("keeps the cached page size when the route settles on an off-page chat after a first draw", async () => {
    const { sidebar, keys, shown } = await restoreClosedSection("category:Alpha");
    expect(shown()).toEqual(keys.slice(0, 15));

    await update(sidebar, { activeRouteId: "chat", sessionKey: keys[19]! });
    expect(shown()).toEqual([...keys.slice(0, 14), keys[19]]);
  });

  async function restoreGroups() {
    const rows = ["A", "B", "C"].flatMap((category) =>
      Array.from({ length: 20 }, (_, index) =>
        session(`${category}-${String(index).padStart(2, "0")}`, { category }),
      ),
    );
    const { sidebar, sessions, gateway } = await mount(rows);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const navigation = sidebar.getSessionNavigationState();
    vi.spyOn(owner, "sidebarSnapshotSettled").mockReturnValue(false);
    owner.restoreSidebarSnapshot({
      ...sidebarBootSnapshot(captureBootRoster(sessions.sessions.state)),
      mode: "chip",
      grouping: "category",
      sections: ["A", "B", "C"].map((category) => ({
        id: `category:${category}`,
        category,
        rows: snapshotSessions(
          rows
            .filter((row) => row.category === category)
            .map((row) => navigation.toSidebarSession(row)),
        ),
        totalRowCount: 20,
        visibleRowCount: 0,
        visibleLimit: 15,
        collapsedVisibleRowCount: 15,
        renderHeader: true,
      })),
    });
    owner.invalidate();
    await settleLitElement(sidebar);
    const keys = (category: string) =>
      rows.filter((row) => row.category === category).map((row) => row.key);
    const shown = (category: string) =>
      owner
        .zonedVisibleSections([])
        .sections.find(({ id }) => id === `category:${category}`)!
        .rows.map((row) => row.key);
    return { sidebar, sessions, gateway, owner, keys, shown };
  }

  it("keeps a visited off-page chat in one cached group while another group changes", async () => {
    const { sidebar, owner, keys, shown } = await restoreGroups();
    const [a, b] = [keys("A"), keys("B")];
    for (const sessionKey of [a[0]!, a[19]!, a[0]!]) {
      await update(sidebar, { activeRouteId: "chat", sessionKey });
    }
    const visited = [...a.slice(0, 15), a[19]!];
    expect(shown("A")).toEqual(visited);

    owner.setVisibleSessionLimit("category:B", 30);
    expect(shown("B")).toEqual(b);
    expect(shown("A")).toEqual(visited);
    owner.sessionOrganizer.toggleSection("category:B");
    expect(shown("A")).toEqual(visited);

    owner.sessionOrganizer.toggleSection("category:A");
    await settleLitElement(sidebar);
    owner.sessionOrganizer.toggleSection("category:A");
    expect(shown("A")).toEqual(a.slice(0, 15));
  });

  it.each(["Collapse", "closing and reopening"])(
    "returns to one page after %s with an off-page chat open",
    async (reset) => {
      const { sidebar, owner, keys, shown } = await restoreGroups();
      const a = keys("A");
      for (const sessionKey of [a[0]!, a[19]!]) {
        await update(sidebar, { activeRouteId: "chat", sessionKey });
      }
      expect(shown("A")).toEqual([...a.slice(0, 15), a[19]]);

      if (reset === "Collapse") {
        owner.resetVisibleSessionLimit("category:A");
      } else {
        owner.sessionOrganizer.toggleSection("category:A");
        await settleLitElement(sidebar);
        owner.sessionOrganizer.toggleSection("category:A");
      }
      await settleLitElement(sidebar);
      expect(shown("A")).toEqual([...a.slice(0, 14), a[19]]);
    },
  );

  it("keeps rows on screen when the first listed chat opened is off the cached page", async () => {
    const { sidebar, keys, shown } = await restoreGroups();
    const a = keys("A");
    await update(sidebar, { activeRouteId: "chat", sessionKey: key("main") });
    await update(sidebar, { sessionKey: a[19]! });
    expect(shown("A")).toEqual([...a.slice(0, 15), a[19]]);
  });

  it("keeps a visited off-page chat when another cached chat is deleted", async () => {
    const { sidebar, owner, keys, shown } = await restoreGroups();
    const a = keys("A");
    for (const sessionKey of [a[0]!, a[19]!, a[0]!]) {
      await update(sidebar, { activeRouteId: "chat", sessionKey });
    }
    owner.restoreSidebarSnapshot(
      removeSidebarSnapshotSession(owner.sidebarSnapshot!, keys("B")[3]!),
    );
    expect(shown("A")).toEqual([...a.slice(0, 15), a[19]]);
  });

  it("keeps a cached group expanded when the signed-in profile loads", async () => {
    const { sidebar, gateway, owner, shown } = await restoreGroups();
    owner.setVisibleSessionLimit("category:A", 45);
    await update(sidebar, () => gateway.publish({ selfUser: { id: "ada", name: "Ada" } }));
    expect(owner.sidebarSnapshot).not.toBeNull();
    expect(owner.sessionData.visibleSessionLimits.get("category:category:A")).toBe(45);
    expect(shown("A")).toHaveLength(20);

    await update(sidebar, () => gateway.publish({ selfUser: { id: "bob", name: "Bob" } }));
    expect(owner.sessionData.visibleSessionLimits.size).toBe(0);
  });

  it("does not call the archived view empty while its cached groups are closed", async () => {
    const { sidebar, owner } = await restoreGroups();
    owner.sessionsStatusFilter = "archived";
    for (const id of ["category:A", "category:B", "category:C"]) {
      owner.sessionOrganizer.toggleSection(id);
    }
    await settleLitElement(sidebar);
    expect(owner.sidebarSnapshot).not.toBeNull();
    expect(owner.visibleSessionRowsInOrder()).toEqual([]);
    expect(sidebar.querySelector(".sidebar-session-empty-hint")).toBeNull();
  });

  it("leaves a closed subgroup of a cached project out of the selectable order after a grouping change", async () => {
    const rows = ["", "Closed", "Open"].map((category, index) =>
      session(`project-${index}`, category ? { category } : {}),
    );
    const { sidebar, sessions } = await mount(rows);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const navigation = sidebar.getSessionNavigationState();
    owner.sessionsNestProjectGroups = true;
    owner.sessionOrganizer.toggleSection(projectSessionGroupId("/repo", "Closed"));
    vi.spyOn(owner, "sidebarSnapshotSettled").mockReturnValue(false);
    owner.restoreSidebarSnapshot({
      ...sidebarBootSnapshot(captureBootRoster(sessions.sessions.state)),
      mode: "chip",
      grouping: "project",
      sections: [
        {
          id: "project:/repo",
          project: { path: "/repo", name: "repo" },
          rows: snapshotSessions(rows.map((row) => navigation.toSidebarSession(row))),
          totalRowCount: 3,
          visibleRowCount: 3,
          visibleLimit: 15,
          collapsedVisibleRowCount: 3,
          renderHeader: true,
        },
      ],
    });
    expect(owner.effectiveSessionsGrouping()).not.toBe("project");
    expect(owner.visibleSessionRowsInOrder().map((row) => row.key)).toEqual([
      rows[0]!.key,
      rows[2]!.key,
    ]);
  });

  it("leaves the rows of a closed cached group out of the selectable order", async () => {
    const { owner, keys } = await restoreGroups();
    owner.sessionOrganizer.toggleSection("category:B");
    expect(owner.visibleSessionRowsInOrder().map((row) => row.key)).toEqual([
      ...keys("A").slice(0, 15),
      ...keys("C").slice(0, 15),
    ]);
  });

  it.each([19, 0])(
    "keeps a visited off-page chat and its neighbors when live rows arrive (then open: %s)",
    async (selected) => {
      const { sidebar, owner, keys, shown } = await restoreClosedSection("category:Alpha", {
        selected: 0,
      });
      await update(sidebar, { sessionKey: keys[19]! });
      await update(sidebar, { sessionKey: keys[selected]! });
      const cached = [...keys.slice(0, 15), keys[19]];
      expect(shown()).toEqual(cached);

      owner.releaseSidebarSnapshot();
      owner.invalidate();
      await settleLitElement(sidebar);
      expect(owner.sidebarSnapshot).toBeNull();
      expect(shown()).toEqual(cached);
    },
  );

  it("keeps a visited off-page live chat when an unused cached copy is cleared", async () => {
    const rows = Array.from({ length: 20 }, (_, index) =>
      session(`alpha-${String(index).padStart(2, "0")}`, { category: "Alpha" }),
    );
    const { sidebar } = await mount(rows);
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    for (const index of [0, 19, 0]) {
      await update(sidebar, { activeRouteId: "chat", sessionKey: rows[index]!.key });
    }
    const shown = () =>
      [
        ...sidebar.querySelectorAll('[data-session-section="category:Alpha"] [data-session-key]'),
      ].map((row) => row.getAttribute("data-session-key"));
    const visited = [...rows.slice(0, 15), rows[19]!].map((row) => row.key);
    expect(shown()).toEqual(visited);

    owner.clearSidebarSnapshot();
    owner.invalidate();
    await settleLitElement(sidebar);
    expect(shown()).toEqual(visited);
  });

  it.each([
    { opened: [19, 0], collapse: false },
    { opened: [19, null, 0], collapse: false },
    { opened: [19, 0, null], collapse: false },
    { opened: [0, 19, 0], collapse: true },
    { opened: [19, 17, 5], collapse: false },
    { opened: [19, null, 17, 5], collapse: false },
  ])(
    "keeps the off-page chat just left when live rows arrive (opened: $opened, Collapse: $collapse)",
    async ({ opened, collapse }) => {
      const { sidebar, owner, keys, shown } = await restoreClosedSection("category:Alpha", {
        selected: opened[0]!,
      });
      for (const index of opened.slice(1)) {
        if (collapse && index === 0) {
          owner.resetVisibleSessionLimit("category:Alpha");
          await settleLitElement(sidebar);
        }
        await update(
          sidebar,
          index === null
            ? { activeRouteId: "chat", sessionKey: "" }
            : { activeRouteId: "chat", sessionKey: keys[index]! },
        );
      }
      const cached = keys.filter((_, index) => index < 15 || opened.includes(index));
      expect(shown()).toEqual(cached);

      owner.releaseSidebarSnapshot();
      owner.invalidate();
      await settleLitElement(sidebar);
      expect(shown()).toEqual(cached);
    },
  );

  it("keeps cached rows still while a chat switch has no route yet", async () => {
    const { sidebar, owner, keys, shown } = await restoreClosedSection("category:Alpha", {
      selected: 19,
    });
    const loaded = [...keys.slice(0, 14), keys[19]];
    expect(shown()).toEqual(loaded);
    await update(sidebar, { sessionKey: "" });
    expect(shown()).toEqual(loaded);

    owner.releaseSidebarSnapshot();
    owner.invalidate();
    await settleLitElement(sidebar);
    expect(shown()).toEqual(keys.slice(0, 15));
  });

  it("collapses a cached page around the last open chat while a chat switch loads", async () => {
    const { sidebar, owner, keys, shown } = await restoreClosedSection("category:Alpha", {
      selected: 0,
    });
    for (const sessionKey of [keys[19]!, keys[5]!, ""]) {
      await update(sidebar, { sessionKey });
    }
    expect(shown()).toEqual([...keys.slice(0, 15), keys[19]]);
    owner.resetVisibleSessionLimit("category:Alpha");
    await settleLitElement(sidebar);
    expect(shown()).toEqual(keys.slice(0, 15));
  });

  it("forgets the last open chat when another cached copy is restored", async () => {
    const { sidebar, owner, keys, shown } = await restoreClosedSection("category:Alpha", {
      selected: 19,
    });
    const snapshot = owner.sidebarSnapshot!;
    owner.clearSidebarSnapshot();
    await update(sidebar, { sessionKey: "" });
    owner.restoreSidebarSnapshot(snapshot);
    owner.invalidate();
    await settleLitElement(sidebar);
    expect(shown()).toEqual(keys.slice(0, 15));
  });

  it.each(["", "agent:main:elsewhere"])(
    "keeps a closed cached group closed when its open chat is left (next: '%s')",
    async (sessionKey) => {
      const storageKey = "openclaw:sidebar:sessions:collapsed-sections";
      const saved = JSON.stringify(["category:Alpha"]);
      localStorage.setItem(storageKey, saved);
      const { sidebar, owner, shown } = await restoreClosedSection("category:Alpha", {
        selected: 0,
      });
      await update(sidebar, { sessionKey });
      expect(owner.sidebarSnapshot).not.toBeNull();
      expect(shown()).toEqual([]);
      expect(localStorage.getItem(storageKey)).toBe(saved);
    },
  );

  it("shows a cached chat that an off-page chat displaced on load", async () => {
    const { sidebar, keys, shown } = await restoreClosedSection("category:Alpha", {
      selected: 19,
    });
    expect(shown()).toEqual([...keys.slice(0, 14), keys[19]]);

    await update(sidebar, { sessionKey: keys[14]! });
    expect(shown()).toEqual([...keys.slice(0, 15), keys[19]]);
  });

  it("redraws cached rows once for repeated requests at the same limit", async () => {
    const { owner } = await restoreClosedSection("category:Alpha");
    const invalidate = vi.spyOn(owner, "invalidate");
    owner.setVisibleSessionLimit("category:Alpha", 30);
    owner.setVisibleSessionLimit("category:Alpha", 30);
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("shows the off-page parent of a nested chat once that chat is selected", async () => {
    const { sidebar, keys, shown } = await restoreClosedSection("category:Alpha", {
      selected: 0,
      nestedUnder: 19,
    });
    expect(shown()).not.toContain(keys[19]);

    await update(sidebar, { sessionKey: key("nested") });
    expect(shown()).toContain(keys[19]);
  });

  it("keeps every saved row of a reopened Coding section", async () => {
    localStorage.setItem("openclaw:sidebar:sessions:collapsed-sections", "[]");
    const { group, keys, shown } = await restoreClosedSection("work");
    expect(shown()).toEqual(keys);
    expect(group.querySelector(".sidebar-session-pagination")).toBeNull();
  });

  it.each([false, true])(
    "applies page controls to cached rows before live data (saved open: %s)",
    async (savedOpen) => {
      const { sidebar, owner, keys, shown, pageButton } = await restoreClosedSection(
        "category:Alpha",
        { visibleLimit: savedOpen ? 30 : 15, savedOpen },
      );
      const press = async () => {
        (await pageButton()).click();
        await settleLitElement(sidebar);
      };
      if (!savedOpen) {
        expect(shown()).toEqual(keys.slice(0, 15));
        await press();
      }
      expect(shown()).toEqual(keys);
      await press();
      expect(shown()).toEqual(keys.slice(0, 15));
      await press();
      expect(shown()).toEqual(keys);
      expect(owner.sidebarSnapshot).not.toBeNull();
    },
  );

  it("does not load more after showing less in a reopened snapshot group", async () => {
    const { owner, pageButton } = await restoreClosedSection("category:Alpha", {
      visibleLimit: 30,
    });
    const showLess = await pageButton();
    const loadMore = vi.spyOn(owner, "loadMoreSidebarSessions");
    showLess.click();
    owner.releaseSidebarSnapshot();
    expect(owner.sidebarSnapshot).toBeNull();
    expect(loadMore).not.toHaveBeenCalled();
  });

  it("reuses a held roster without enumerating it for each navigation read", async () => {
    const first = session("first");
    const { sidebar } = await mount([first]);
    const result = sidebar.sessionData.sessionsResult!;
    const enumerate = vi.fn(Reflect.ownKeys);
    sidebar.sessionData.sessionResultsByAgent = new Proxy<Record<string, SessionsListResult>>(
      { main: result },
      { ownKeys: enumerate },
    );
    const navigation = sidebar.getSessionNavigationState();
    enumerate.mockClear();

    expect(sidebar.findSidebarSessionByKey(first.key)?.label).toBe("first");
    expect(sidebar.getSessionNavigationState()).toBe(navigation);
    expect(sidebar.findSidebarSessionByKey(first.key)?.label).toBe("first");
    expect(enumerate).not.toHaveBeenCalled();

    const added = session("added", { key: "agent:work:added", agentId: "work" });
    sidebar.sessionData.sessionResultsByAgent = new Proxy<Record<string, SessionsListResult>>(
      { main: result, work: { ...result, sessions: [added], count: 1 } },
      { ownKeys: enumerate },
    );
    const replacement = sidebar.getSessionNavigationState();
    expect(replacement).not.toBe(navigation);
    expect(sidebar.findSidebarSessionByKey(added.key)?.label).toBe("added");
    expect(sidebar.sessionProjection.createdOrder.has(added.key)).toBe(true);
    enumerate.mockClear();
    expect(sidebar.getSessionNavigationState()).toBe(replacement);
    expect(sidebar.findSidebarSessionByKey(first.key)?.label).toBe("first");
    expect(enumerate).not.toHaveBeenCalled();
  });

  it("refreshes collapsed Other when a background wait starts and ends", async () => {
    const chat = session("background", { hasActiveRun: false });
    const peer = session("peer", { category: "Planning" });
    const { sidebar, publish } = await mount([chat, peer]);
    const other = sidebar.querySelector('[data-session-section="ungrouped"]')!;
    other.querySelector<HTMLButtonElement>(".sidebar-session-group-toggle")!.click();
    await settleLitElement(sidebar);
    const dot = () => other.querySelector(".sidebar-session-group-running");
    expect(dot()).toBeNull();
    publish([{ ...chat, yieldWaitReasons: ["background-command"] }, peer]);
    await vi.waitFor(() => expect(dot()).not.toBeNull());
    const toggle = other.querySelector(".sidebar-session-group-toggle");
    expect(toggle?.getAttribute("aria-description")).toBe("Active run");
    publish([chat, peer]);
    await vi.waitFor(() => expect(dot()).toBeNull());
    expect(toggle?.hasAttribute("aria-description")).toBe(false);
  });

  it("shares one cached row graph between navigation, geometry and badge consumers", async () => {
    const target = session("shared-cached-row", { unread: true });
    const mounted = await mount([target]);
    const { sidebar } = mounted;
    const owner = await restoreCachedRows(mounted, [target], {
      totalRowCount: 1,
      visibleRowCount: 1,
      visibleLimit: 10,
      collapsedVisibleRowCount: 1,
    });
    const navigationRow = owner.findSidebarMenuSessionByKey(target.key);
    const badgeRow = () => owner.readSessionPullRequestRows().find((row) => row.key === target.key);
    expect(navigationRow).toBeDefined();
    expect(badgeRow()).toBe(navigationRow);
    expect(owner.reconciledSidebarZone().sessionRows.get(target.key)).toBe(navigationRow);
    await update(sidebar, { activeRouteId: "chat", sessionKey: target.key });
    // The route marks the row at render time; every consumer keeps the same row.
    expect(owner.sidebarRouteSelection().highlightedKey).toBe(target.key);
    expect(owner.findSidebarMenuSessionByKey(target.key)).toBe(navigationRow);
    expect(badgeRow()).toBe(navigationRow);
    expect(owner.reconciledSidebarZone().sessionRows.get(target.key)).toBe(navigationRow);
  });

  it("keeps saved Coding rows readable without paging a retired section", async () => {
    const rows = Array.from({ length: 45 }, (_, i) =>
      session(`saved-${i}`, { updatedAt: 100 - i }),
    );
    const mounted = await mount(rows);
    const { sidebar } = mounted;
    const owner = await restoreCachedRows(
      mounted,
      rows.slice(0, 15),
      { totalRowCount: 45, visibleRowCount: 15, visibleLimit: 15, collapsedVisibleRowCount: 15 },
      "category",
      "work",
    );
    const saved = sidebar.querySelector('[data-session-section="work"]');
    expect(saved?.querySelectorAll(".sidebar-recent-session")).toHaveLength(15);
    expect(saved?.querySelector('[aria-label="Show more"]')).toBeNull();
    owner.releaseSidebarSnapshot();
    owner.invalidate();
    await settleLitElement(sidebar);
    expect(sidebar.querySelector('[data-session-section="work"]')).toBeNull();
    const more = await vi.waitFor(() => {
      const button = sidebar.querySelector<HTMLButtonElement>(
        '[data-session-section="ungrouped"] button[aria-label="Show more"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });
    more.click();
    await vi.waitFor(() => expect(mounted.row(rows[29]!.key)).not.toBeNull());
  });

  it("does not page a collapsed group absent from the live roster", async () => {
    const { sidebar, sessions } = await mount([session("other")]);
    sessions.publishList({
      result: { ...sessions.sessions.state.result!, hasMore: true, nextOffset: 1 },
    });
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const id = "category:Archived";
    owner.sessionOrganizer.collapsedSessionSections = new Set([id]);
    owner.setVisibleSessionLimit(id, 30);
    sessions.refresh.mockClear();
    await owner.loadMoreSidebarSessions(new Set([id]));
    expect(sessions.refresh).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "fulfills a cached disclosure across a smaller live window (stale collapse: %s)",
    async (stale) => {
      const rows = Array.from({ length: 120 }, (_, index) =>
        session("row-" + index, { updatedAt: 120 - index }),
      );
      const mounted = await mount(rows.slice(0, 60));
      const { sidebar, sessions } = mounted;
      const first = { ...sessions.sessions.state.result!, hasMore: true, nextOffset: 60 };
      sessions.publishList({ result: first });
      sessions.refresh.mockImplementation(async (options) => {
        const offset = options?.offset ?? 0;
        if (!offset) {
          return;
        }
        const loaded = rows.slice(0, offset + 15);
        sessions.publishList({
          result: {
            ...first,
            sessions: loaded,
            count: loaded.length,
            nextOffset: loaded.length,
            totalCount: rows.length,
            hasMore: loaded.length < rows.length,
          },
        });
      });
      const owner = await restoreCachedRows(
        mounted,
        rows.slice(0, 75),
        { totalRowCount: 120, visibleRowCount: 75, visibleLimit: 75, collapsedVisibleRowCount: 15 },
        "category",
      );
      const more = await vi.waitFor(() => {
        const button = sidebar.querySelector<HTMLButtonElement>(
          '[data-session-section="ungrouped"] button[aria-label="Show more"]',
        );
        expect(button).not.toBeNull();
        return button!;
      });
      if (stale) {
        owner.sessionOrganizer.collapsedSessionSections = new Set(["ungrouped"]);
      }
      more.click();
      owner.releaseSidebarSnapshot();
      owner.invalidate();
      await vi.waitFor(() =>
        expect(sidebar.querySelector('[data-session-key="' + rows[89]!.key + '"]')).not.toBeNull(),
      );
      expect(
        sessions.refresh.mock.calls.flatMap(([options]) =>
          options?.offset ? [options.offset] : [],
        ),
      ).toEqual([60, 75]);
    },
  );

  it("continues a disclosure the cached rows filled when the live window is smaller", async () => {
    const rows = Array.from({ length: 40 }, (_, index) =>
      session(`row-${index}`, { updatedAt: 40 - index }),
    );
    const mounted = await mount(rows.slice(0, 20));
    const { sidebar, sessions } = mounted;
    const first = { ...sessions.sessions.state.result!, hasMore: true, nextOffset: 20 };
    sessions.publishList({ result: first });
    sessions.refresh.mockImplementation(async (options) => {
      if (options?.offset) {
        sessions.publishList({
          result: { ...first, sessions: rows, count: 40, nextOffset: null, hasMore: false },
        });
      }
    });
    const owner = await restoreCachedRows(
      mounted,
      rows,
      { totalRowCount: 40, visibleRowCount: 0, visibleLimit: 15, collapsedVisibleRowCount: 15 },
      "category",
    );
    const shown = () => sidebar.querySelectorAll(".sidebar-recent-session").length;
    expect(shown()).toBe(15);
    owner.setVisibleSessionLimit("ungrouped", 30);
    await settleLitElement(sidebar);
    expect(shown()).toBe(30);

    owner.releaseSidebarSnapshot();
    owner.invalidate();
    await vi.waitFor(() => expect(sessions.refresh).toHaveBeenCalled());
    await vi.waitFor(() => expect(shown()).toBe(30));
  });

  it("pages rows cached under another grouping by the current one, through the live handoff", async () => {
    const rows = Array.from({ length: 60 }, (_, index) =>
      session(`row-${index}`, { updatedAt: 60 - index }),
    );
    const mounted = await mount(rows.slice(0, 32));
    const { sidebar, sessions } = mounted;
    const first = { ...sessions.sessions.state.result!, hasMore: true, nextOffset: 32 };
    sessions.publishList({ result: first });
    sessions.refresh.mockImplementation(async (options) => {
      if (options?.offset) {
        sessions.publishList({
          result: { ...first, sessions: rows, count: 60, nextOffset: null, hasMore: false },
        });
      }
    });
    setSessionsGrouping(getAppSidebarOwner(sidebar.hostElement)!.sessionOrganizer, "none");
    const owner = await restoreCachedRows(
      mounted,
      rows,
      { totalRowCount: 60, visibleRowCount: 0, visibleLimit: 15, collapsedVisibleRowCount: 15 },
      "category",
    );
    const shown = () => sidebar.querySelectorAll(".sidebar-recent-session").length;
    const buttons = () =>
      [...sidebar.querySelectorAll(".sidebar-session-pagination__button")].map((button) =>
        button.textContent?.trim(),
      );
    expect(shown()).toBe(30);
    await vi.waitFor(() => expect(buttons()).toHaveLength(1));

    owner.setVisibleSessionLimit("ungrouped", 45);
    await settleLitElement(sidebar);
    expect(shown()).toBe(45);
    expect(buttons()).toHaveLength(2);
    owner.resetVisibleSessionLimit("ungrouped");
    await settleLitElement(sidebar);
    expect(shown()).toBe(30);
    expect(buttons()).toHaveLength(1);

    owner.setVisibleSessionLimit("ungrouped", 45);
    sessions.publishList({ result: first });
    const loadMore = vi.spyOn(owner, "loadMoreSidebarSessions");
    owner.releaseSidebarSnapshot();
    expect(loadMore).toHaveBeenCalledWith(new Set(["ungrouped"]));
    owner.invalidate();
    await vi.waitFor(() => expect(sessions.sessions.state.result!.sessions).toHaveLength(60));
    await settleLitElement(sidebar);
    expect(shown()).toBe(45);
  });

  it("does not page the live list for a cached group the current grouping lacks", async () => {
    const { sidebar, sessions, owner } = await restoreGroups();
    owner.sessionsGrouping = "none";
    owner.setVisibleSessionLimit("category:B", 30);
    await settleLitElement(sidebar);
    sessions.publishList({
      result: { ...sessions.sessions.state.result!, hasMore: true, nextOffset: 60 },
    });
    sessions.refresh.mockClear();
    owner.releaseSidebarSnapshot();
    owner.invalidate();
    await settleLitElement(sidebar);
    expect(sessions.refresh).not.toHaveBeenCalled();
  });

  it.each([
    { savedGrouping: "none", grouping: "category", visible: 30, first: 15, more: 30 },
    { savedGrouping: "category", grouping: "none", visible: 45, first: 30, more: 45 },
  ] as const)(
    "starts an open page cached under $savedGrouping at the first page of $grouping",
    async ({ savedGrouping, grouping, visible, first, more }) => {
      const rows = Array.from({ length: visible }, (_, index) => session(`row-${index}`));
      const mounted = await mount(rows);
      const { sidebar } = mounted;
      const buttons = () => sidebar.querySelectorAll(".sidebar-session-pagination__button");
      setSessionsGrouping(getAppSidebarOwner(sidebar.hostElement)!.sessionOrganizer, grouping);
      const owner = await restoreCachedRows(
        mounted,
        rows,
        {
          totalRowCount: 60,
          visibleRowCount: visible,
          visibleLimit: visible,
          collapsedVisibleRowCount: savedGrouping === "none" ? 30 : 15,
        },
        savedGrouping,
      );
      const shown = () => sidebar.querySelectorAll(".sidebar-recent-session").length;
      expect(owner.sidebarSnapshot).not.toBeNull();
      expect(shown()).toBe(first);
      await vi.waitFor(() => expect(buttons()).toHaveLength(1));
      (buttons()[0] as HTMLButtonElement).click();
      await settleLitElement(sidebar);
      expect(shown()).toBe(more);
      expect(buttons()).toHaveLength(2);
    },
  );

  it.each([
    { savedGrouping: "none", cached: 15, button: "Show more", limit: 30, continues: true },
    { savedGrouping: "none", cached: 10, button: "Show more", limit: 30, continues: true },
    { savedGrouping: "category", cached: 15, button: "Show more", limit: 30, continues: true },
    { savedGrouping: "none", cached: 45, button: "Collapse", limit: 30, continues: false },
  ] as const)(
    "hands $button on $cached rows cached under $savedGrouping to the live flat list: $continues",
    async ({ savedGrouping, cached, button, limit, continues }) => {
      const rows = Array.from({ length: 60 }, (_, index) =>
        session(`row-${index}`, { updatedAt: 60 - index }),
      );
      const mounted = await mount(rows.slice(0, 20));
      const { sidebar, sessions } = mounted;
      const first = { ...sessions.sessions.state.result!, hasMore: true, nextOffset: 20 };
      setSessionsGrouping(getAppSidebarOwner(sidebar.hostElement)!.sessionOrganizer, "none");
      const owner = await restoreCachedRows(
        mounted,
        rows.slice(0, cached),
        {
          totalRowCount: 60,
          visibleRowCount: cached,
          visibleLimit: savedGrouping === "none" ? Math.max(cached, 30) : 15,
          collapsedVisibleRowCount: Math.min(cached, 30),
        },
        savedGrouping,
      );
      const control = await vi.waitFor(() => {
        const found = sidebar.querySelector<HTMLButtonElement>(
          `.sidebar-session-pagination__button[aria-label="${button}"]`,
        );
        expect(found).not.toBeNull();
        return found!;
      });
      control.click();
      await settleLitElement(sidebar);
      expect(owner.sessionData.visibleSessionLimits.get("none:ungrouped")).toBe(limit);
      sessions.publishList({ result: first });
      const loadMore = vi.spyOn(owner, "loadMoreSidebarSessions");
      owner.releaseSidebarSnapshot();
      expect(loadMore.mock.calls).toEqual(continues ? [[new Set(["ungrouped"])]] : []);
    },
  );

  it.each([
    { grouping: "none", steps: [30, 45, 60, 30, 45] },
    { grouping: "category", steps: [15, 30, 45, 60, 15, 30] },
  ] as const)(
    "adds one page per click after collapsing a large cached page under $grouping",
    async ({ grouping, steps }) => {
      const rows = Array.from({ length: 60 }, (_, index) => session(`row-${index}`));
      const mounted = await mount(rows);
      const { sidebar } = mounted;
      setSessionsGrouping(getAppSidebarOwner(sidebar.hostElement)!.sessionOrganizer, grouping);
      await restoreCachedRows(
        mounted,
        rows,
        {
          totalRowCount: 60,
          visibleRowCount: 60,
          visibleLimit: 60,
          collapsedVisibleRowCount: steps[0],
        },
        grouping,
      );
      const shown = () => sidebar.querySelectorAll(".sidebar-recent-session").length;
      expect(shown()).toBe(60);
      const seen: number[] = [];
      for (const _ of steps) {
        // The first button is Show more until every row is shown, then Collapse.
        const button = await vi.waitFor(() => {
          const found = sidebar.querySelector<HTMLButtonElement>(
            ".sidebar-session-pagination__button",
          );
          expect(found).not.toBeNull();
          return found!;
        });
        button.click();
        await settleLitElement(sidebar);
        seen.push(shown());
      }
      expect(seen).toEqual(steps);
    },
  );

  it("does not page the live Other for a flat list cached without grouping", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => session(`row-${index}`));
    const mounted = await mount(rows.slice(0, 5));
    const { sessions } = mounted;
    const owner = await restoreCachedRows(
      mounted,
      rows,
      { totalRowCount: 60, visibleRowCount: 30, visibleLimit: 30, collapsedVisibleRowCount: 30 },
      "none",
    );
    expect(owner.effectiveSessionsGrouping()).toBe("category");
    owner.setVisibleSessionLimit("ungrouped", 45);
    sessions.publishList({
      result: { ...sessions.sessions.state.result!, hasMore: true, nextOffset: 5 },
    });
    const loadMore = vi.spyOn(owner, "loadMoreSidebarSessions");
    owner.releaseSidebarSnapshot();
    expect(loadMore).not.toHaveBeenCalled();
  });

  it("collapses cached rows of a headerless Other despite a saved collapse", async () => {
    const rows = Array.from({ length: 45 }, (_, index) => session(`row-${index}`));
    const mounted = await mount(rows);
    const { sidebar } = mounted;
    const owner = await restoreCachedRows(
      mounted,
      rows,
      { totalRowCount: 45, visibleRowCount: 45, visibleLimit: 45, collapsedVisibleRowCount: 15 },
      "category",
    );
    owner.sessionOrganizer.collapsedSessionSections = new Set(["ungrouped"]);
    owner.resetVisibleSessionLimit("ungrouped");
    await settleLitElement(sidebar);
    expect(owner.sidebarSnapshot).not.toBeNull();
    expect(sidebar.querySelectorAll(".sidebar-recent-session")).toHaveLength(15);
  });

  it.each([
    { savedGrouping: "none", grouping: "none", limit: undefined, expected: 45 },
    { savedGrouping: "none", grouping: "category", limit: undefined, expected: 15 },
    { savedGrouping: "category", grouping: "none", limit: undefined, expected: 30 },
    { savedGrouping: "category", grouping: "category", limit: 15, expected: 15 },
    { savedGrouping: "category", grouping: "category", limit: 60, expected: 60 },
    { savedGrouping: undefined, grouping: "none", limit: undefined, expected: 30 },
  ] as const)(
    "keeps $savedGrouping pagination isolated in $grouping through cached handoff",
    async ({ savedGrouping, grouping, limit, expected }) => {
      const sessionsToShow = Array.from({ length: 61 }, (_, index) => session(`row-${index}`));
      const mounted = await mount(sessionsToShow);
      const { sidebar } = mounted;
      const owner = getAppSidebarOwner(sidebar.hostElement)!;
      const sectionId = "ungrouped";
      expect(
        sidebar.querySelector("[data-session-section]")?.getAttribute("data-session-section"),
      ).toBe(sectionId);
      setSessionsGrouping(owner.sessionOrganizer, savedGrouping ?? "category");
      await restoreCachedRows(
        mounted,
        sessionsToShow.slice(0, 45),
        {
          totalRowCount: 61,
          visibleRowCount: 45,
          visibleLimit: 45,
          collapsedVisibleRowCount: savedGrouping === "none" ? 30 : 15,
        },
        savedGrouping,
      );
      setSessionsGrouping(owner.sessionOrganizer, grouping);
      if (grouping !== (savedGrouping ?? "category")) {
        await settleLitElement(sidebar);
        expect(
          sidebar.querySelectorAll(".sidebar-session-content .sidebar-recent-session"),
        ).toHaveLength(expected);
      }
      if (limit !== undefined) {
        owner.setVisibleSessionLimit(sectionId, limit);
      }
      owner.releaseSidebarSnapshot();
      owner.invalidate();
      await settleLitElement(sidebar);
      expect(
        sidebar.querySelectorAll(".sidebar-session-content .sidebar-recent-session"),
      ).toHaveLength(expected);
    },
  );

  it("starts Other at one page when the grouping changes after visiting an off-page cached chat", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => session(`row-${index}`));
    const mounted = await mount(rows);
    const { sidebar } = mounted;
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const shown = () =>
      sidebar.querySelectorAll(".sidebar-session-content .sidebar-recent-session").length;
    setSessionsGrouping(owner.sessionOrganizer, "none");
    await restoreCachedRows(
      mounted,
      rows,
      {
        totalRowCount: 60,
        visibleRowCount: 60,
        visibleLimit: 60,
        collapsedVisibleRowCount: 30,
      },
      "none",
    );
    owner.resetVisibleSessionLimit("ungrouped");
    for (const index of [0, 40, 0]) {
      await update(sidebar, { activeRouteId: "chat", sessionKey: rows[index]!.key });
    }
    expect(shown()).toBe(31);

    setSessionsGrouping(owner.sessionOrganizer, "category");
    await settleLitElement(sidebar);
    expect(owner.sidebarSnapshot).toBeNull();
    expect(shown()).toBe(15);
  });

  it("prepares initially hidden session rows from shell inputs while keeping later owner updates parked", async () => {
    const target = session("question-proof");
    const sessions = createSessionsHarness("main", []);
    const client = createQuestionClient();
    const gateway = createGatewayHarness(client);
    gateway.publish({ phase: "connecting", client: null, hello: null });
    const context = createContext(gateway.gateway, sessions.sessions);
    const provider = createApplicationContextProvider(context);
    const sidebar = await createSidebarElement();
    sidebar.navigationVisible = false;
    sidebar.connected = false;
    sidebar.activeRouteId = "chat";
    provider.append(sidebar.hostElement);
    document.body.append(provider);
    onTestFinished(() => provider.remove());
    await settleLitElement(sidebar);
    const row = () => sidebar.querySelector(`[data-session-key="${target.key}"]`);
    expect(row()).toBeNull();

    sessions.publishList({
      result: { ...sessions.sessions.state.result!, sessions: [target], count: 1 },
    });
    gateway.publish({ phase: "connected", client, hello: gatewayHelloForMethods([]) });
    sidebar.connected = true;
    const gatewayStatus = {
      kind: "connected" as const,
      lastError: null,
      queuedCount: 0,
      onRetry: vi.fn(),
    };
    sidebar.gatewayStatus = gatewayStatus;
    sidebar.sessionKey = target.key;
    await waitForSolid(() => expect(row()?.textContent).toContain("question-proof"));
    expect(sidebar.navigationVisible).toBe(false);
    const heldRow = row();
    const reads = sessions.list.mock.calls.length;
    const created = session("created-while-hidden");
    const createdRow = () => sidebar.querySelector(`[data-session-key="${created.key}"]`);

    sessions.publishList({
      result: {
        ...sessions.sessions.state.result!,
        sessions: [{ ...target, label: "Updated while hidden" }, created],
        count: 2,
      },
    });
    await settleLitElement(sidebar);
    expect(createdRow()).toBeNull();

    sidebar.gatewayStatus = { ...gatewayStatus };
    await settleLitElement(sidebar);
    expect(createdRow()).toBeNull();
    expect(row()).toBe(heldRow);
    expect(row()?.textContent).toContain("question-proof");
    expect(row()?.textContent).not.toContain("Updated while hidden");
    expect(sessions.list).toHaveBeenCalledTimes(reads);
    sidebar.navigationVisible = true;
    await waitForSolid(() => {
      expect(row()?.textContent).toContain("Updated while hidden");
      expect(createdRow()?.textContent).toContain("created-while-hidden");
    });
  });

  it("keeps a pending boot read across connected view recreation and retires it on detach", async () => {
    const pending = createDeferred<SidebarSnapshotModel | null>();
    const read = vi
      .spyOn(SessionSnapshotStore.prototype, "readSidebar")
      .mockReturnValue(pending.promise);
    const sessions = createSessionsHarness("main", [key("cached")]);
    const gateway = createGatewayHarness(createQuestionClient());
    gateway.publish({ phase: "connecting", client: null, hello: null });
    const context = createContext(gateway.gateway, sessions.sessions, makeBootRoster());
    onTestFinished(
      admitSidebarBootScope(gateway.gateway, {
        scope: gateway.gateway.connection.gatewayUrl,
        recoveryScope: "synthetic-account",
        profileId: null,
      }),
    );
    const { sidebar, provider } = await mountSidebarContext(context);
    const host = sidebar.hostElement;
    const owner = getAppSidebarOwner(host);
    expect(host.querySelector("aside.sidebar")).toBeNull();
    provider.setContext({ ...context });
    await settleLitElement(sidebar);
    expect(getAppSidebarOwner(host)).toBe(owner);
    expect(host.querySelector("aside.sidebar")).toBeNull();
    pending.resolve({
      ...sidebarBootSnapshot(captureBootRoster(sessions.sessions.state)),
      mode: "chip",
    });
    await waitForSolid(() =>
      expect(host.querySelector("aside.sidebar")?.getAttribute("data-snapshot-state")).toBe(
        "cached",
      ),
    );
    expect(read).toHaveBeenCalledOnce();
    host.remove();
    await settleLitElement(sidebar);
    provider.append(host);
    await waitForSolid(() =>
      expect(host.querySelector("aside.sidebar")?.getAttribute("data-snapshot-state")).toBe("live"),
    );
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([
    { mode: "chip", profile: "ada", limits: [30] },
    { mode: "chip", profile: "bob", limits: [] },
    { mode: "roster", profile: "ada", limits: [30] },
    { mode: "roster", profile: "bob", limits: [] },
  ] as const)(
    "gives $profile the page limits $limits after ada's cached $mode group was expanded",
    async ({ mode, profile, limits }) => {
      const pending = createDeferred<SidebarSnapshotModel | null>();
      vi.spyOn(SessionSnapshotStore.prototype, "readSidebar").mockReturnValue(pending.promise);
      const sessions = createSessionsHarness("main", [key("cached")]);
      const client = createQuestionClient();
      const gateway = createGatewayHarness(client);
      gateway.publish({ phase: "connecting", client: null, hello: null });
      const context = createContext(gateway.gateway, sessions.sessions, makeBootRoster());
      onTestFinished(
        admitSidebarBootScope(gateway.gateway, {
          scope: gateway.gateway.connection.gatewayUrl,
          recoveryScope: "synthetic-account",
          profileId: "ada",
        }),
      );
      const { sidebar } = await mountSidebarContext(context);
      const owner = getAppSidebarOwner(sidebar.hostElement)!;
      sidebar.sidebarAgentsMode = mode;
      vi.spyOn(owner, "sidebarSnapshotSettled").mockReturnValue(false);
      pending.resolve({
        ...sidebarBootSnapshot(captureBootRoster(sessions.sessions.state)),
        mode,
      });
      await waitForSolid(() => expect(owner.sidebarSnapshot).not.toBeNull());
      owner.setVisibleSessionLimit(mode === "roster" ? "agent:main" : "category:A", 30);
      const raised = () => [
        ...(mode === "roster"
          ? owner["rosterVisibleSessionLimits"]
          : owner.sessionData.visibleSessionLimits
        ).values(),
      ];
      expect(raised()).toEqual([30]);

      const hello = gatewayHelloForMethods([]);
      gateway.publish({
        phase: "connected",
        client,
        hello: {
          ...hello,
          auth: { role: "operator", scopes: [], recoveryScope: "synthetic-account" },
        },
        selfUser: { id: profile, name: profile },
      });
      await settleLitElement(sidebar);
      expect(raised()).toEqual(limits);
    },
  );

  it("adds no sidebar placeholder for a create; the listed row arrives while naming runs", async () => {
    const old = session("old");
    const created = session("dashboard:creating", { label: undefined, titlePending: true });
    const { sidebar, context, gateway, publish, row } = await mount([old]);
    sidebar.activeRouteId = "chat";
    sidebar.sessionKey = created.key;
    gateway.publish({ sessionKey: old.key });
    const creation = { sessionKey: created.key, admitted: false };
    const release = context.chatSubmissions.beginCreate({
      creation,
      message: null,
      canDisplay: () => true,
    });
    try {
      await settleLitElement(sidebar);
      expect(sidebar.getRouteSessionKey()).toBe(created.key);
      expect(sidebar.sidebarRouteSelection().highlightedKey).toBeNull();
      expect(sidebar.querySelector(".skeleton")).toBeNull();
      expect(row(created.key)).toBeNull();
      creation.admitted = true;
      context.chatSubmissions.acceptCreate({
        creation,
        displayName: "Accepted title",
        canDisplay: () => true,
      });
      await settleLitElement(sidebar);
      expect(sidebar.textContent).not.toContain("Accepted title");
      publish([created, old]);
      await settleLitElement(sidebar);
      const listed = row(created.key);
      expect(listed?.classList.contains("sidebar-recent-session--naming")).toBe(true);
      expect(listed?.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(sidebar.querySelector(".skeleton")).toBeNull();
      expect(context.chatSubmissions.readAcceptedCreate()).toBeUndefined();
      publish([{ ...created, label: "Release review", titlePending: false }, old]);
      await settleLitElement(sidebar);
      expect(row(created.key)).toBe(listed);
      expect(listed?.classList.contains("sidebar-recent-session--naming")).toBe(false);
      expect(listed?.querySelector('[aria-busy="true"]')).toBeNull();
      expect(listed?.textContent).toContain("Release review");
    } finally {
      release();
    }
  });

  it("refreshes Home and selection while retaining held rows across descriptor changes", async () => {
    const home = session("main", { lastMessagePreview: "Home before" });
    const first = session("first");
    const second = session("second", { owner: { actor: bob } });
    const projectHome = vi.spyOn(sidebarAgentSessionRows, "projectSidebarHomeSession");
    const describeState = vi.spyOn(sessionLeadingIndicator, "describeSessionState");
    const { sidebar, row, publish } = await mount([home, first, second]);
    publish([
      { ...home, lastMessagePreview: "Home after" },
      { ...first, label: "Renamed first" },
      second,
    ]);
    await settleLitElement(sidebar);
    expect(row(first.key)?.textContent).toContain("Renamed first");
    expect(projectHome.mock.results.at(-1)?.value.lastMessagePreview).toBe("Home after");
    const firstRow = row(first.key);
    const secondRow = row(second.key);
    describeState.mockClear();
    await update(sidebar, { activeRouteId: "chat", sessionKey: first.key });
    expect(sidebar.sidebarRouteSelection().highlightedKey).toBe(first.key);
    expect(row(first.key)?.querySelector("a")?.getAttribute("aria-current")).toBe("page");
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    projectRows.mockClear();
    await update(sidebar, () => {
      owner.sessionData.activeSessionLineageSelectedRow = { ...first, label: "Detail title" };
      owner.invalidate();
    });
    expect(projectRows).not.toHaveBeenCalled();
    expect(row(first.key)).toBe(firstRow);
    expect(row(first.key)?.querySelector("a")?.getAttribute("aria-current")).toBe("page");
    await update(sidebar, { sessionKey: second.key });
    expect(projectRows).not.toHaveBeenCalled();
    expect(sidebar.sidebarRouteSelection().highlightedKey).toBe(second.key);
    expect(row(first.key)?.querySelector("a")?.getAttribute("aria-current")).toBeNull();
    expect(row(first.key)).toBe(firstRow);
    expect(row(second.key)).toBe(secondRow);
    expect(firstRow?.querySelector("a")?.getAttribute("aria-current")).toBeNull();
    expect(secondRow?.querySelector("a")?.getAttribute("aria-current")).toBe("page");
    expect(describeState).not.toHaveBeenCalled();
    publish([home, { ...first, hasActiveRun: true, unread: true }, second]);
    await settleLitElement(sidebar);
    expect(describeState).toHaveBeenCalled();
    expect(row(first.key)?.querySelector(".sr-only")?.textContent).toContain("Unread");

    const outside = session("outside");
    await update(sidebar, () => {
      owner.sessionData.activeSessionLineageSelectedRow = outside;
      sidebar.sessionKey = outside.key;
      owner.invalidate();
    });
    expect(row(outside.key)?.textContent).toContain("outside");
    await update(sidebar, () => {
      owner.sessionData.activeSessionLineageSelectedRow = { ...outside, label: "Updated detail" };
      owner.invalidate();
    });
    expect(row(outside.key)?.textContent).toContain("Updated detail");
    expect(row(outside.key)?.querySelector("a")?.getAttribute("aria-current")).toBe("page");
    await update(sidebar, () => {
      owner.sessionData.activeSessionLineageSelectedRow = second;
      sidebar.sessionKey = second.key;
      owner.invalidate();
    });
    expect(row(outside.key)).toBeNull();
    expect(row(second.key)?.querySelector("a")?.getAttribute("aria-current")).toBe("page");
  });

  it.each([
    { statusFilter: "snoozed", adopted: false },
    { statusFilter: "active", adopted: true },
  ] as const)(
    "refreshes $statusFilter snooze visibility (adopted=$adopted)",
    async ({ statusFilter, adopted }) => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      const target = session(
        "adopted",
        adopted ? { key: "agent:work:adopted", agentId: "work" } : {},
      );
      const snoozed = { ...target, snoozedUntil: 11_000, snoozedAt: 9_000 };
      const { sidebar, sessions, row } = await mount(adopted ? [] : [snoozed]);
      sidebar.sessionsStatusFilter = statusFilter;
      if (adopted) {
        const cachedResult = { ...sessions.sessions.state.result!, sessions: [target], count: 1 };
        sidebar.sessionData.sessionResultsByAgent = { work: cachedResult };
        sidebar.sessionData.sessionCatalogs = catalogPage([
          { threadId: "adopted-thread", sessionKey: target.key, name: "Adopted catalog thread" },
        ]).catalogs;
        sidebar.invalidate();
        await settleLitElement(sidebar);
        expect(row(target.key)?.hasAttribute("data-catalog-session-key")).toBe(true);
        sidebar.sessionData.sessionResultsByAgent = {
          work: { ...cachedResult, sessions: [snoozed] },
        };
        sidebar.invalidate();
      }
      await settleLitElement(sidebar);
      expect(row(target.key) !== null).toBe(statusFilter === "snoozed");
      sidebar.invalidate();
      await settleLitElement(sidebar);
      await advanceSidebarTime(sidebar, 999);
      expect(row(target.key) !== null).toBe(statusFilter === "snoozed");
      await advanceSidebarTime(sidebar, 2);
      expect(row(target.key) !== null).toBe(statusFilter === "active");
      if (adopted) {
        expect(row(target.key)?.hasAttribute("data-catalog-session-key")).toBe(true);
        expect(row(target.key)?.textContent).toContain("adopted");
      }
    },
  );

  it("re-arms snoozed visibility for the next deadline without a new list", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const first = session("first-wake", { snoozedUntil: 11_000, snoozedAt: 9_000 });
    const second = session("second-wake", { snoozedUntil: 12_000, snoozedAt: 9_000 });
    const { sidebar, row, sessions } = await mount([first, second]);
    sidebar.sessionsStatusFilter = "snoozed";
    await settleLitElement(sidebar);
    expect(row(first.key)).not.toBeNull();
    expect(row(second.key)).not.toBeNull();
    const reads = sessions.list.mock.calls.length;

    await advanceSidebarTime(sidebar, 11_001 - Date.now());
    expect(row(first.key)).toBeNull();
    expect(row(second.key)).not.toBeNull();

    await advanceSidebarTime(sidebar, 12_001 - Date.now());
    expect(row(first.key)).toBeNull();
    expect(row(second.key)).toBeNull();
    expect(sessions.list).toHaveBeenCalledTimes(reads);
  });

  it("updates timed attention, questions, and approvals without replacing the row", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const expiresAt = 11_000;
    const target = session("attention", {
      agentStatus: { note: "Waiting for credentials", attention: "key", expiresAt },
    });
    const { sidebar, gateway, row, publishApprovals } = await mount([target]);
    const attention = (kind: string) =>
      row(target.key)?.querySelector(`[data-session-attention="${kind}"]`);
    expect(attention("agent")).not.toBeNull();
    projectRows.mockClear();
    await advanceSidebarTime(sidebar, expiresAt - Date.now());
    expect(projectRows).not.toHaveBeenCalled();
    expect(attention("agent")).not.toBeNull();
    await advanceSidebarTime(sidebar, 1);
    expect(projectRows).toHaveBeenCalled();
    expect(attention("agent")).toBeNull();
    await update(sidebar, () =>
      gateway.publishEvent("question.requested", {
        id: "question-memo",
        sessionKey: target.key,
        agentId: "main",
        status: "pending",
        questions: [
          {
            questionId: "continue",
            header: "Continue",
            question: "Continue checking?",
            options: [],
          },
        ],
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
      }),
    );
    expect(attention("question")?.getAttribute("aria-label")).toContain("Continue checking?");
    const parent = sidebar.hostElement.parentElement!;
    sidebar.hostElement.remove();
    parent.append(sidebar.hostElement);
    await settleLitElement(sidebar);
    expect(attention("question")).not.toBeNull();
    await update(sidebar, () =>
      gateway.publishEvent("question.resolved", { id: "question-memo", status: "cancelled" }),
    );
    expect(attention("question")).toBeNull();
    await update(sidebar, () =>
      publishApprovals([
        {
          id: "approval-memo",
          kind: "exec",
          createdAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
          request: { command: "git diff", sessionKey: target.key, agentId: "main" },
        },
      ]),
    );
    expect(attention("approval")?.getAttribute("aria-label")).toContain("git diff");
    await update(sidebar, () => publishApprovals([]));
    expect(attention("approval")).toBeNull();
  });

  it("re-projects one row per change and rebuilds only its ancestors under interleaved changes", async () => {
    const parent = session("parent", { updatedAt: 90, childSessions: [key("child")] });
    const child = session("child", {
      updatedAt: 80,
      parentSessionKey: parent.key,
      spawnedBy: parent.key,
    });
    let rows = [
      parent,
      child,
      ...Array.from({ length: 40 }, (_, index) =>
        session(`row-${index}`, { updatedAt: 70 - index }),
      ),
    ];
    const { sidebar, publish } = await mount(rows);
    await update(sidebar, () => sidebar.setSessionSortMode("updated"));
    const nodes = () => {
      const byKey = new Map<string, SidebarRecentSession>();
      const visit = (node: SidebarRecentSession) => {
        byKey.set(node.key, node);
        node.children.forEach(visit);
      };
      sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState()).forEach(visit);
      return byKey;
    };
    const projections = vi.spyOn(sessionRename, "resolveSessionRenameValue");
    const change = async (changes: Record<string, Partial<GatewaySessionRow>>) => {
      rows = rows.map((row) => {
        const fields = changes[row.key.slice("agent:main:".length)];
        return fields ? { ...row, ...fields } : row;
      });
      const before = nodes();
      projections.mockClear();
      await update(sidebar, () => publish(rows));
      const after = nodes();
      expect([...after.keys()].toSorted()).toEqual([...before.keys()].toSorted());
      return {
        projected: projections.mock.calls.map(([row]) => row.key).toSorted(),
        rebuilt: [...after]
          .filter(([nodeKey, node]) => before.get(nodeKey) !== node)
          .map(([nodeKey]) => nodeKey),
        order: sidebar
          .selectedAgentSessionRows(sidebar.getSessionNavigationState())
          .map((node) => node.key),
      };
    };

    const status = await change({ "row-5": { status: "running", hasActiveRun: true } });
    expect(status.projected).toEqual([key("row-5")]);
    expect(status.rebuilt).toEqual([key("row-5")]);

    const reorder = await change({ "row-30": { updatedAt: 100 } });
    expect(reorder.projected).toEqual([key("row-30")]);
    expect(reorder.rebuilt).toEqual([key("row-30")]);
    expect(reorder.order[0]).toBe(key("row-30"));

    const nested = await change({ child: { unread: true } });
    expect(nested.projected).toEqual([key("child")]);
    expect(nested.rebuilt.toSorted()).toEqual([key("child"), key("parent")]);
    expect(nodes().get(key("parent"))?.unreadChildCount).toBe(1);

    const interleaved = await change({
      "row-2": { label: "Renamed row" },
      child: { unread: false },
      "row-9": { updatedAt: 101 },
    });
    expect(interleaved.projected).toEqual([key("child"), key("row-2"), key("row-9")]);
    expect(interleaved.rebuilt.toSorted()).toEqual([
      key("child"),
      key("parent"),
      key("row-2"),
      key("row-9"),
    ]);
    expect(interleaved.order.slice(0, 2)).toEqual([key("row-9"), key("row-30")]);
    expect(nodes().get(key("row-2"))?.label).toBe("Renamed row");
    expect(nodes().get(key("parent"))?.unreadChildCount).toBe(0);
  });

  it("keeps the row structure across presentation and order changes and rebuilds it once per global change", async () => {
    const parent = session("parent", { updatedAt: 90, childSessions: [key("child")] });
    const child = session("child", {
      updatedAt: 80,
      parentSessionKey: parent.key,
      spawnedBy: parent.key,
    });
    let rows = [
      parent,
      child,
      ...Array.from({ length: 40 }, (_, index) =>
        session(`row-${index}`, { updatedAt: 70 - index }),
      ),
    ];
    const { sidebar, publish } = await mount(rows);
    await update(sidebar, () => sidebar.setSessionSortMode("updated"));
    // Only the structural pass promotes main-session children to roots.
    const passes = vi.spyOn(sessionParent, "collectPromotedMainChildRows");
    const roots = () =>
      sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState()).map((node) => node.key);
    const change = async (changes: Record<string, Partial<GatewaySessionRow>>) => {
      rows = rows.map((row) => {
        const fields = changes[row.key.slice("agent:main:".length)];
        return fields ? { ...row, ...fields } : row;
      });
      passes.mockClear();
      await update(sidebar, () => publish(rows));
      return passes.mock.calls.length;
    };
    const byActivity = () =>
      rows
        .filter((row) => row.key !== child.key)
        .toSorted((a, b) => b.updatedAt! - a.updatedAt! || a.key.localeCompare(b.key))
        .map((row) => row.key);

    expect(await change({ "row-5": { status: "running", hasActiveRun: true } })).toBe(0);
    expect(roots()).toEqual(byActivity());

    expect(await change({ "row-30": { updatedAt: 100 }, child: { updatedAt: 95 } })).toBe(0);
    expect(roots()).toEqual(byActivity());
    expect(roots()[0]).toBe(key("row-30"));

    expect(await change({ "row-9": { updatedAt: 1 }, "row-3": { updatedAt: 101 } })).toBe(0);
    expect(roots()).toEqual(byActivity());

    expect(await change({ "row-7": { archived: true } })).toBe(1);
    expect(roots()).not.toContain(key("row-7"));

    passes.mockClear();
    await update(sidebar, { sessionsStatusFilter: "all" });
    expect(passes).toHaveBeenCalledTimes(1);
    expect(roots()).toContain(key("row-7"));
    passes.mockClear();
    await update(sidebar, { sessionsShowCron: true });
    expect(passes).toHaveBeenCalledTimes(1);
    expect(await change({ "row-1": { unread: true } })).toBe(0);
  });

  it("rebuilds the structure after a snooze deadline that passed during the build", () => {
    vi.useFakeTimers();
    vi.setSystemTime(999);
    const structure = new sidebarAgentSessionRows.SidebarAgentRowsStructure();
    const rows = [session("snoozed", { snoozedUntil: 1_000 })];
    const builds = vi.fn(() => {
      vi.setSystemTime(1_001);
      return {
        roots: [],
        rowsByKey: new Map(),
        childKeysByParent: new Map(),
        isChildSessionVisible: () => true,
        snoozeTime: () => undefined,
        mainSessionKeys: new Set<string>(),
        selectedFallback: undefined,
        sortedFrom: 0,
        sortedTo: 0,
      };
    });
    structure.read([], [["rows", rows]], () => 0, builds);
    structure.read([], [["rows", rows]], () => 0, builds);
    expect(builds).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the structure when sources that shared a row replace it differently", () => {
    const structure = new sidebarAgentSessionRows.SidebarAgentRowsStructure();
    const row = session("shared", { updatedAt: 10 });
    const builds = vi.fn(() => ({
      roots: [],
      rowsByKey: new Map(),
      childKeysByParent: new Map(),
      isChildSessionVisible: () => true,
      snoozeTime: () => undefined,
      mainSessionKeys: new Set<string>(),
      selectedFallback: undefined,
      sortedFrom: 0,
      sortedTo: 0,
    }));
    const read = (rows: GatewaySessionRow[], child: GatewaySessionRow[]) =>
      structure.read(
        [],
        [
          ["rows", rows],
          [`child:${key("parent")}`, child],
        ],
        () => 0,
        builds,
      );
    read([row], [row]);
    const fresh = { ...row, updatedAt: 20 };
    read([fresh], [fresh]);
    expect(builds).toHaveBeenCalledTimes(1);
    read([fresh], [{ ...fresh, updatedAt: 30 }]);
    expect(builds).toHaveBeenCalledTimes(2);
    const roster = { ...fresh, updatedAt: 40 };
    read([roster], [{ ...fresh, updatedAt: 41 }]);
    expect(builds).toHaveBeenCalledTimes(2);
  });

  it("keeps the structure across a refresh with fresh row objects and rechecks Gateway-timed snoozes", async () => {
    let rows = Array.from({ length: 40 }, (_, index) =>
      session(`row-${index}`, { updatedAt: 70 - index }),
    );
    rows[2] = { ...rows[2]!, snoozedUntil: 500 };
    const { sidebar, publish } = await mount(rows);
    let gatewayTime = 100;
    // The structure samples the Gateway clock once per read and each snoozed pin reads it.
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    vi.spyOn(owner, "gatewayPinTime", "get").mockImplementation(() => gatewayTime);
    vi.spyOn(owner, "gatewayTimeForSavedPin").mockImplementation((row) =>
      row.snoozedUntil === undefined ? undefined : gatewayTime,
    );
    await update(sidebar, () => sidebar.setSessionSortMode("updated"));
    const passes = vi.spyOn(sessionParent, "collectPromotedMainChildRows");
    const roots = () =>
      sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState()).map((node) => node.key);
    const refresh = async (changes: Record<string, Partial<GatewaySessionRow>> = {}) => {
      rows = rows.map((row) => ({ ...row, ...changes[row.key.slice("agent:main:".length)] }));
      passes.mockClear();
      await update(sidebar, () => publish(rows));
      return passes.mock.calls.length;
    };
    const byActivity = () =>
      rows
        .filter((row) => row.key !== key("row-2") || gatewayTime >= 500)
        .toSorted((a, b) => b.updatedAt! - a.updatedAt!)
        .map((row) => row.key);
    await refresh();
    expect(roots()).toEqual(byActivity());

    expect(
      await refresh({
        "row-4": { updatedAt: 100 },
        "row-20": { updatedAt: 99 },
        "row-0": { updatedAt: 0 },
      }),
    ).toBe(0);
    expect(roots()).toEqual(byActivity());

    gatewayTime = 200;
    expect(await refresh({ "row-9": { unread: true } })).toBe(0);
    expect(roots()).not.toContain(key("row-2"));

    gatewayTime = 600;
    expect(await refresh({ "row-9": { unread: false } })).toBe(1);
    expect(roots()).toEqual(byActivity());
  });

  it("replaces held running subtitles at their deadline after reparenting without a full row projection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const target = session("running", {
      hasActiveRun: true,
      activeRunIds: ["run-memo"],
      status: "running",
    });
    const { sidebar, row, sessions, gateway } = await mount([target]);
    sidebar.sessionsShowPreview = true;
    sidebar.sidebarLiveActivity = true;
    sidebar.connected = true;
    await vi.waitFor(() => expect(sessions.subscribeMessages).toHaveBeenCalledOnce());
    const narrate = (text: string) =>
      gateway.publishEvent("session.narration", {
        sessionKey: target.key,
        runId: "run-memo",
        text,
      });
    narrate("First activity");
    await settleLitElement(sidebar);
    expect(row(target.key)?.textContent).toContain("First activity");
    await vi.advanceTimersByTimeAsync(500);
    const sections = vi.spyOn(SidebarSessionProjection.prototype, "project");
    const resolveAttention = vi.spyOn(sidebar.attention, "resolve");
    narrate("Second activity");
    await settleLitElement(sidebar);
    expect(sections).not.toHaveBeenCalled();
    expect(row(target.key)?.textContent).toContain("First activity");
    expect(resolveAttention).not.toHaveBeenCalled();
    const parent = sidebar.hostElement.parentElement!;
    sidebar.hostElement.remove();
    parent.append(sidebar.hostElement);
    await settleLitElement(sidebar);
    narrate("Second activity");
    await settleLitElement(sidebar);
    projectRows.mockClear();
    sections.mockClear();
    await advanceSidebarTime(sidebar, 1_499);
    expect(row(target.key)?.textContent).toContain("First activity");
    expect(sections).not.toHaveBeenCalled();
    await advanceSidebarTime(sidebar, 1);
    expect(row(target.key)?.textContent).toContain("Second activity");
    expect(row(target.key)?.textContent).not.toContain("First activity");
    expect(sections).not.toHaveBeenCalled();
    expect(projectRows).not.toHaveBeenCalled();
  });
});

describe("sidebar one-row publish", () => {
  const ROWS = 5_000;

  // Rows visited by the projection walk on one publish: one memo read per visited row.
  async function visits(sidebar: Sidebar, publish: () => void) {
    const reads = vi.spyOn(SidebarSessionRowProjection.prototype, "read");
    await update(sidebar, publish);
    sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState());
    const keys = new Set(reads.mock.calls.map(([row]) => row.key));
    reads.mockRestore();
    return [...keys].toSorted();
  }

  async function mountLarge(extra: GatewaySessionRow[] = []) {
    let rows = [
      ...extra,
      ...Array.from({ length: ROWS }, (_, index) =>
        session(`row-${index}`, { updatedAt: 10_000 - index }),
      ),
    ];
    const mounted = await mount(rows);
    await update(mounted.sidebar, () => mounted.sidebar.setSessionSortMode("updated"));
    const roots = () =>
      mounted.sidebar
        .selectedAgentSessionRows(mounted.sidebar.getSessionNavigationState())
        .map((node) => node.key);
    return {
      ...mounted,
      roots,
      rows: () => rows,
      // Unchanged rows keep their objects, as the session owner publishes them.
      change: (changes: Record<string, Partial<GatewaySessionRow> | null>) =>
        visits(mounted.sidebar, () => {
          rows = rows.flatMap((row) => {
            const name = row.key.slice("agent:main:".length);
            if (!(name in changes)) {
              return [row];
            }
            const fields = changes[name];
            return fields ? [{ ...row, ...fields }] : [];
          });
          mounted.publish(rows);
        }),
    };
  }

  it("visits only the changed row when one of 5,000 rows changes status", async () => {
    const { change } = await mountLarge();
    expect(await change({ "row-2500": { status: "running", hasActiveRun: true } })).toEqual([
      key("row-2500"),
    ]);
  });

  it("visits only the moved row when one of 5,000 rows reorders", async () => {
    const { change, roots } = await mountLarge();
    expect(await change({ "row-4000": { updatedAt: 20_000 } })).toEqual([key("row-4000")]);
    expect(roots()[0]).toBe(key("row-4000"));
  });

  it("visits a deep child and its ancestors only when the child changes", async () => {
    const grand = session("grand", { updatedAt: 30_000, childSessions: [key("mid")] });
    const mid = session("mid", {
      updatedAt: 29_000,
      parentSessionKey: grand.key,
      spawnedBy: grand.key,
      childSessions: [key("leaf")],
    });
    const leaf = session("leaf", {
      updatedAt: 28_000,
      parentSessionKey: mid.key,
      spawnedBy: mid.key,
    });
    const { change } = await mountLarge([grand, mid, leaf]);
    const visited = await change({ leaf: { status: "running", hasActiveRun: true } });
    expect(visited).toContain(key("leaf"));
    expect(visited.every((visitedKey) => [grand.key, mid.key, leaf.key].includes(visitedKey))).toBe(
      true,
    );
  });

  it("visits only the parent when a parent with children changes", async () => {
    const parent = session("parent", { updatedAt: 30_000, childSessions: [key("child")] });
    const child = session("child", {
      updatedAt: 29_000,
      parentSessionKey: parent.key,
      spawnedBy: parent.key,
    });
    const { change } = await mountLarge([parent, child]);
    expect(await change({ parent: { label: "Renamed parent" } })).toEqual([parent.key]);
  });

  it("visits only the row that moves to another section", async () => {
    const { sidebar, change } = await mountLarge();
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    await update(sidebar, () => setSessionsGrouping(owner.sessionOrganizer, "category"));
    expect(await change({ "row-10": { category: "Research" } })).toEqual([key("row-10")]);
    const { sections } = sidebar.zonedVisibleSections(
      sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState()),
    );
    expect(
      sections.find((section) => section.category === "Research")?.rows.map((row) => row.key),
    ).toContain(key("row-10"));
  });

  it("handles bulk operations on 5,000 rows with one structure pass at most and no root scan per row", async () => {
    const { sidebar, change, roots, rows, publish } = await mountLarge();
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    // Work per operation: structure passes, and searches of a list the size of the roots.
    // A publish still looks up the current route row a few times (unchanged from base),
    // so the bound is a small constant; a search per changed row would count in thousands.
    const work = async (operation: () => Promise<unknown>) => {
      const passes = vi.spyOn(sessionParent, "collectPromotedMainChildRows");
      const searches = (["includes", "indexOf", "find", "findIndex", "splice"] as const).map(
        (method) => vi.spyOn(Array.prototype, method),
      );
      await operation();
      const counted = {
        passes: passes.mock.calls.length,
        rootScans: searches
          .flatMap((spy) => spy.mock.contexts)
          .filter((list) => (list as unknown[]).length >= 1_000).length,
      };
      [passes, ...searches].forEach((spy) => spy.mockRestore());
      expect(counted.rootScans).toBeLessThan(10);
      return counted;
    };
    const removed = Array.from({ length: 2_000 }, (_, index) => `row-${index * 2}`);
    expect(
      await work(() => change(Object.fromEntries(removed.map((name) => [name, null])))),
    ).toMatchObject({ passes: 0 });
    expect(roots()).toHaveLength(ROWS - 2_000);
    expect(roots()).not.toContain(key("row-0"));

    expect(
      (
        await work(() =>
          update(sidebar, () => setSessionsGrouping(owner.sessionOrganizer, "category")),
        )
      ).passes,
    ).toBeLessThanOrEqual(1);

    const moved = Array.from({ length: 1_000 }, (_, index) => `row-${index * 4 + 1}`);
    expect(
      await work(() =>
        change(Object.fromEntries(moved.map((name) => [name, { category: "Research" }]))),
      ),
    ).toMatchObject({ passes: 0 });
    const research = sidebar
      .zonedVisibleSections(sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState()))
      .sections.find((section) => section.category === "Research")
      ?.rows.map((row) => row.key);
    expect(research).toContain(key("row-1"));
    expect(research).not.toContain(key("row-3"));

    const added = Array.from({ length: 2_000 }, (_, index) =>
      session(`added-${index}`, { updatedAt: 1 + index }),
    );
    expect(
      (await work(() => update(sidebar, () => publish([...rows(), ...added])))).passes,
    ).toBeLessThanOrEqual(1);
    expect(roots()).toContain(key("added-0"));

    expect(
      (await work(() => update(sidebar, { sessionsShowCron: true }))).passes,
    ).toBeLessThanOrEqual(1);
  });

  it("places a coding chat that gains or loses its worktree or changes group as a full pass would", async () => {
    const { sidebar, change, rows } = await mountLarge();
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    await update(sidebar, () => setSessionsGrouping(owner.sessionOrganizer, "category"));
    // The projected tree (every row, in order) and each section's identity and size. The
    // visible window is left out: it keeps rows already shown, so it depends on history.
    const projected = (target: Sidebar) => {
      const tree = target.selectedAgentSessionRows(target.getSessionNavigationState());
      const flat = (node: (typeof tree)[number]): unknown[] => [
        node.key,
        node.workSession,
        node.worktreeId,
        node.category,
        node.children.map(flat),
      ];
      return {
        tree: tree.map(flat),
        sections: target
          .zonedVisibleSections(tree)
          .sections.map((section) => [section.id, section.renderHeader, section.totalRowCount]),
      };
    };
    // A fresh sidebar over the same rows is the full pass the incremental result must equal.
    const fullPass = async () => {
      const fresh = await mount(rows());
      await update(fresh.sidebar, () => fresh.sidebar.setSessionSortMode("updated"));
      await update(fresh.sidebar, () =>
        setSessionsGrouping(
          getAppSidebarOwner(fresh.sidebar.hostElement)!.sessionOrganizer,
          "category",
        ),
      );
      return projected(fresh.sidebar);
    };
    const section = (name: string) =>
      sidebar
        .zonedVisibleSections(sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState()))
        .sections.find((candidate) => candidate.rows.some((row) => row.key === key(name)));
    const passes = vi.spyOn(sessionParent, "collectPromotedMainChildRows");
    const worktree = { id: "wt-1", branch: "feature/ui", repoRoot: "/synthetic/repo" };

    for (const fields of [
      { worktree },
      { worktree: undefined },
      { worktree, category: "Research" },
      { category: undefined },
      { worktree: undefined },
    ] satisfies Partial<GatewaySessionRow>[]) {
      const before = passes.mock.calls.length;
      await change({ "row-10": fields });
      expect(passes.mock.calls.length).toBe(before);
      const placed = section("row-10");
      expect(placed?.id).toBe(fields.category ? "category:Research" : "ungrouped");
      expect(placed?.rows.find((row) => row.key === key("row-10"))?.workSession).toBe(
        Boolean(rows().find((row) => row.key === key("row-10"))?.worktree),
      );
      expect(projected(sidebar)).toEqual(await fullPass());
    }
    passes.mockRestore();
  });

  it("updates the collapsed group when a row or its child starts or stops without a structure pass", async () => {
    const child = session("hidden-child", {
      parentSessionKey: key("row-4000"),
      spawnedBy: key("row-4000"),
      updatedAt: 1,
    });
    const { sidebar, change } = await mountLarge([child]);
    await update(sidebar, { sidebarEntries: [`session:${key("row-0")}`] });
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    await update(sidebar, () => {
      owner.sessionOrganizer.collapsedSessionSections = new Set(["ungrouped"]);
    });
    const other = () =>
      sidebar
        .zonedVisibleSections(sidebar.selectedAgentSessionRows(sidebar.getSessionNavigationState()))
        .sections.find((section) => section.id === "ungrouped");
    const passes = vi.spyOn(sessionParent, "collectPromotedMainChildRows");
    expect(other()?.collapsedRunning).toBe(false);

    await change({ "row-3000": { yieldWaitReasons: ["background-command"] } });
    expect(other()?.collapsedRunning).toBe(true);
    await change({ "row-3000": { yieldWaitReasons: undefined } });
    expect(other()?.collapsedRunning).toBe(false);

    await change({ "hidden-child": { yieldWaitReasons: ["background-command"] } });
    expect(other()?.collapsedRunning).toBe(true);
    await change({ "hidden-child": { yieldWaitReasons: undefined } });
    expect(other()?.collapsedRunning).toBe(false);
    expect(passes).not.toHaveBeenCalled();
    passes.mockRestore();
  });

  it("prunes key memos and member eligibility for removed rows without a structure pass", async () => {
    const { sidebar, change } = await mountLarge();
    const structure = (
      sidebar as unknown as { rowsStructure: { keys: ReadonlySet<string>; revision: number } }
    ).rowsStructure;
    const revision = structure.revision;
    const passes = vi.spyOn(sessionParent, "collectPromotedMainChildRows");
    const retained = vi.spyOn(sessionKeys, "retainUiSessionKeyMemos");
    await change({ "row-77": null, "row-78": null });
    const work = {
      passes: passes.mock.calls.length,
      retained: retained.mock.calls.map(([keys]) => keys),
    };
    passes.mockRestore();
    retained.mockRestore();
    expect(work.passes).toBe(0);
    expect(structure.revision).toBeGreaterThan(revision);
    expect(structure.keys.has(key("row-77"))).toBe(false);
    expect(work.retained.at(-1)?.has(key("row-78"))).toBe(false);
    expect(work.retained.at(-1)?.has(key("row-79"))).toBe(true);
  });

  it("visits no row when one of 5,000 rows is deleted", async () => {
    const { change, roots } = await mountLarge();
    expect(await change({ "row-77": null })).toEqual([]);
    expect(roots()).not.toContain(key("row-77"));
    expect(roots()).toHaveLength(ROWS - 1);
  });
});

describe("sidebar hidden state", () => {
  async function mountHidden(rows: GatewaySessionRow[]) {
    const mounted = await mount(rows);
    await update(mounted.sidebar, () => mounted.sidebar.setSessionSortMode("updated"));
    const passes = vi.spyOn(sessionParent, "collectPromotedMainChildRows");
    const shown = (sessionKey: string) =>
      Boolean(
        findSidebarSessionInTree(
          mounted.sidebar.selectedAgentSessionRows(mounted.sidebar.getSessionNavigationState()),
          (row) => row.key === sessionKey,
        ),
      );
    return { ...mounted, passes, shown };
  }

  const family = () => {
    const parent = session("parent", { updatedAt: 50, childSessions: [key("child")] });
    const child = session("child", {
      updatedAt: 49,
      parentSessionKey: parent.key,
      spawnedBy: parent.key,
    });
    const others = Array.from({ length: 20 }, (_, index) =>
      session(`other-${index}`, { updatedAt: 40 - index }),
    );
    return { parent, child, rows: [parent, child, ...others] };
  };

  it("hides a pending archive at once, also a child, and shows it again when it settles unarchived", async () => {
    const { parent, child, rows } = family();
    const { sidebar, sessions, shown } = await mountHidden(rows);
    expect(shown(child.key)).toBe(true);
    let finishChild: (() => void) | null = null;
    await update(sidebar, () => {
      finishChild = sessions.sessions.beginArchive(child.key, child.sessionId);
    });
    expect(shown(child.key)).toBe(false);
    expect(shown(parent.key)).toBe(true);
    let finishParent: (() => void) | null = null;
    await update(sidebar, () => {
      finishParent = sessions.sessions.beginArchive(parent.key, parent.sessionId);
    });
    expect(shown(parent.key)).toBe(false);
    // A failed or undone archive ends its pending state without archiving.
    await update(sidebar, () => {
      finishChild?.();
      finishParent?.();
    });
    expect(shown(parent.key)).toBe(true);
    expect(shown(child.key)).toBe(true);
  });

  it("hides a pending or confirmed deletion at once, also a child, and shows it again on rollback", async () => {
    const { parent, child, rows } = family();
    const { sidebar, sessions, shown } = await mountHidden(rows);
    await update(sidebar, () => sessions.setDeletionState(child.key, "pending"));
    expect(shown(child.key)).toBe(false);
    expect(shown(parent.key)).toBe(true);
    await update(sidebar, () => sessions.setDeletionState(child.key, undefined));
    expect(shown(child.key)).toBe(true);
    await update(sidebar, () => sessions.setDeletionState(key("other-3"), "confirmed"));
    expect(shown(key("other-3"))).toBe(false);
  });

  it("archives many rows for one full pass", async () => {
    const { rows } = family();
    const { sidebar, sessions, shown, passes } = await mountHidden(rows);
    passes.mockClear();
    await update(sidebar, () => {
      for (const row of rows.slice(2)) {
        sessions.sessions.beginArchive(row.key, row.sessionId);
      }
    });
    expect(passes).toHaveBeenCalledTimes(1);
    expect(rows.slice(2).some((row) => shown(row.key))).toBe(false);
    expect(shown(key("parent"))).toBe(true);
  });

  it("takes pull request summaries on many rows in one full pass and equal rewrites in none", async () => {
    const { rows } = family();
    const { sidebar, sessions, passes } = await mountHidden(rows);
    const write = (state: "open" | "merged") =>
      update(sidebar, () => {
        rows.forEach((row, index) =>
          sessions.sessions.setPullRequestSummary(row.key, { numbers: [index], state }),
        );
      });
    passes.mockClear();
    await write("open");
    expect(passes).toHaveBeenCalledTimes(1);
    passes.mockClear();
    await write("open");
    expect(passes).not.toHaveBeenCalled();
  });

  it("shows a snoozed row at its deadline with no event, and after a late timer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const snoozed = session("snoozed", { updatedAt: 60, snoozedUntil: 11_000 });
    const { sidebar, shown, passes } = await mountHidden([
      snoozed,
      ...Array.from({ length: 10 }, (_, index) =>
        session(`row-${index}`, { updatedAt: 50 - index }),
      ),
    ]);
    expect(shown(snoozed.key)).toBe(false);
    passes.mockClear();
    // A background tab runs the wake timer late; the row shows once it fires.
    vi.setSystemTime(70_000);
    await vi.advanceTimersByTimeAsync(1_100);
    await settleLitElement(sidebar);
    expect(shown(snoozed.key)).toBe(true);
    expect(passes).toHaveBeenCalledTimes(1);
  });

  it("shows a woken row on the next event before its timer fires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    let rows = [
      session("snoozed", { updatedAt: 60, snoozedUntil: 11_000 }),
      ...Array.from({ length: 10 }, (_, index) =>
        session(`row-${index}`, { updatedAt: 50 - index }),
      ),
    ];
    const { sidebar, shown, publish } = await mountHidden(rows);
    expect(shown(key("snoozed"))).toBe(false);
    vi.setSystemTime(12_000);
    rows = rows.map((row) => (row.key === key("row-4") ? { ...row, unread: true } : row));
    await update(sidebar, () => publish(rows));
    expect(shown(key("snoozed"))).toBe(true);
    // A clock moved backward snoozes it again on the next event.
    vi.setSystemTime(10_500);
    rows = rows.map((row) => (row.key === key("row-4") ? { ...row, unread: false } : row));
    await update(sidebar, () => publish(rows));
    expect(shown(key("snoozed"))).toBe(false);
  });

  it("follows a snooze changed or removed early", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    let rows = [
      session("snoozed", { updatedAt: 60, snoozedUntil: 20_000 }),
      ...Array.from({ length: 10 }, (_, index) =>
        session(`row-${index}`, { updatedAt: 50 - index }),
      ),
    ];
    const { sidebar, shown, publish } = await mountHidden(rows);
    const snooze = async (snoozedUntil: number | undefined) => {
      rows = rows.map((row) => (row.key === key("snoozed") ? { ...row, snoozedUntil } : row));
      await update(sidebar, () => publish(rows));
    };
    expect(shown(key("snoozed"))).toBe(false);
    await snooze(11_000);
    expect(shown(key("snoozed"))).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    await settleLitElement(sidebar);
    expect(shown(key("snoozed"))).toBe(true);
    await snooze(30_000);
    expect(shown(key("snoozed"))).toBe(false);
    await snooze(undefined);
    expect(shown(key("snoozed"))).toBe(true);
  });
});
