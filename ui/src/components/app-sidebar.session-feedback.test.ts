/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { SessionsCatalogListResult } from "../../../packages/gateway-protocol/src/index.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import { type GatewayBrowserClient, GatewayRequestError } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { makeBootRoster } from "../app/bootstrap.test-support.ts";
import { patchSettings } from "../app/settings.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import { createSessionCapability } from "../lib/sessions/index.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { isSubagentSessionKey } from "../lib/sessions/session-key.ts";
import { sessionMenu } from "../test-helpers/app-sidebar-cases/multi-select-support.ts";
import {
  mountRoster,
  owners,
  selectFilter,
  sessionKeys,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import {
  catalogPage,
  createContext,
  createGateway,
  createGatewayHarness,
  createSessionsHarness,
  createSessionState,
  mountSidebar,
  mountSidebarContext,
  TWO_AGENTS,
} from "../test-helpers/app-sidebar.ts";
import { registerSessionPluginAction } from "../test-helpers/control-ui-plugin-action.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import { settleLitElement } from "../test-helpers/lit-settle.ts";
import { menuItemLabels, openSubmenu } from "../test-helpers/session-menu.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  SIDEBAR_SESSION_PAGE_SIZE,
  storeSidebarSessionOwnerFilter,
} from "./app-sidebar-session-types.ts";
import { areSessionCatalogsSettled } from "./session-data-catalog.ts";
import "./app-sidebar.tsx";
import { setSessionsGrouping, setSessionsShowCron } from "./session-organizer-menu.runtime.ts";

const hint = "No active sessions match this filter";
const localPagination = '[data-session-section="ungrouped"] button[aria-label="Show more"]';
const pagination = ".sidebar-session-pagination--roster button";
type Roster = Awaited<ReturnType<typeof mountRoster>>;
const pageButton = (sidebar: HTMLElement, selector = pagination) =>
  vi.waitFor(() => {
    const button = sidebar.querySelector<HTMLButtonElement>(selector);
    expect(button).not.toBeNull();
    return button!;
  });

async function expectHint(sidebar: Roster["sidebar"], visible = false) {
  await settleLitElement(sidebar);
  expect(sidebar.textContent?.includes(hint)).toBe(visible);
}

async function selectStatus(sidebar: Roster["sidebar"], status: string) {
  await selectFilter(sidebar, `status:${status}`);
  const input = sidebar.querySelector<HTMLInputElement>(
    `#sidebar-sessions-status input[value="${status}"]`,
  );
  expect(input?.checked).toBe(true);
  expect(sidebar.textContent).not.toContain(hint);
}

async function emptyCatalogFixture() {
  const fixture = await mountRoster(undefined, []);
  await selectFilter(fixture.sidebar, "owner:profile-ada");
  await vi.waitFor(() => expect(fixture.sidebar.textContent).toContain(hint));
  const enableCatalog = () =>
    fixture.gatewayHarness.publish({
      hello: {
        ...fixture.gatewayHarness.gateway.snapshot.hello!,
        features: { methods: ["sessions.catalog.list"] },
      },
    });
  const original = fixture.request.getMockImplementation()!;
  const reply = (read: () => Promise<SessionsCatalogListResult>) =>
    fixture.request.mockImplementation((method, ...args) =>
      method === "sessions.catalog.list" ? read() : original(method, ...args),
    );
  return { ...fixture, enableCatalog, reply };
}

function matchingCatalog(): SessionsCatalogListResult {
  const page = catalogPage([{ threadId: "fixture-thread", name: "Catalog conversation" }]);
  const catalog = page.catalogs[0]!;
  catalog.capabilities.archive = false;
  Object.assign(catalog.hosts[0]!.sessions[0]!, {
    status: "stored",
    canArchive: false,
    createdActor: { type: "human", id: "profile-ada", label: "Ada" },
  });
  return page;
}

async function useSidebarMode(
  sidebar: Roster["sidebar"],
  context: Roster["context"],
  mode: "chip" | "roster",
) {
  sidebar.sidebarAgentsMode = mode;
  await settleLitElement(sidebar);
  if (mode === "roster") {
    await vi.waitFor(() =>
      expect(rosterActivityStore(context).snapshot).toMatchObject({
        loading: false,
        result: expect.anything(),
      }),
    );
    await settleLitElement(sidebar);
  }
}

describe("sidebar session feedback", () => {
  it("shows a categorized chat in Custom groups during a worker lookup failure", async () => {
    const parent = "agent:main:project";
    const child = "agent:main:dashboard:grouped";
    const worker = "agent:main:subagent:review";
    const harness = createSessionsHarness("main", [parent]);
    harness.list.mockResolvedValue({ ...harness.result, hasMore: true, nextOffset: 1 });
    const client = createTestGatewayClient((method) => {
      if (method === "sessions.describe") {
        throw new GatewayRequestError({
          code: "UNAVAILABLE",
          message: "Busy",
          retryable: true,
          retryAfterMs: 7_000,
        });
      }
      return {};
    });
    const { sidebar } = await mountSidebar(createGateway(client), harness.sessions);
    await selectFilter(sidebar, "status:all");
    setSessionsGrouping(sidebar.sessionOrganizer, "category");
    await sidebar.sessionData.refreshSidebarSessions();
    harness.list.mockResolvedValue({
      ...sessionsResult([
        ...harness.result.sessions,
        { key: child, kind: "direct", spawnedBy: worker, category: "Design" },
      ]),
      hasMore: false,
      nextOffset: null,
    });
    await sidebar.sessionData.loadMoreSidebarSessions();
    await vi.waitFor(() =>
      expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).toContain(child),
    );
  });

  it.each([false, true])(
    "waits for fresh continued membership when returning to an agent (pending=%s)",
    async (pendingAcrossDeparture) => {
      const stale = "agent:main:old-paged",
        fresh = "agent:main:new-paged";
      let rows = Array.from({ length: 601 }, (_, index) => ({
        key: index === 250 ? stale : `agent:main:row-${index}`,
        kind: "direct" as const,
        updatedAt: 1000 - index,
      }));
      const delayed = createDeferred();
      const oldReply = createDeferred();
      const oldStarted = createDeferred();
      let holdOld = false;
      let oldRead: Promise<void> | undefined;
      let holdMain = false;
      const request = createGatewayRequestMock(async (method, raw) => {
        if (method === "sessions.subscribe") {
          return { subscribed: true };
        }
        if (method === "sessions.groups.list") {
          return { groups: [], sectionOrder: [] };
        }
        if (method !== "sessions.list") {
          return {};
        }
        const query = raw as {
          agentId?: string;
          spawnedBy?: string;
          limit?: number;
          offset?: number;
          excludeSubagentKeys?: boolean;
        };
        if (query.agentId === "research" || query.spawnedBy) {
          return { ...sessionsResult([], 2), hasMore: false, nextOffset: null };
        }
        const admittedRows = rows;
        if (holdOld && query.excludeSubagentKeys) {
          oldStarted.resolve();
          await oldReply.promise;
        } else if (holdMain && query.excludeSubagentKeys) {
          await delayed.promise;
        }
        const offset = query.offset ?? 0,
          limit = query.limit ?? 200;
        const page = admittedRows.slice(offset, offset + limit),
          next = offset + page.length;
        return {
          ...sessionsResult(page, holdMain ? 3 : 1),
          totalCount: rows.length,
          limitApplied: limit,
          offset,
          nextOffset: next < rows.length ? next : null,
          hasMore: next < rows.length,
        };
      });
      const gateway = createGatewayHarness(createTestGatewayClient(request));
      const initial = createContext(
        gateway.gateway,
        createTestSessionCapability(gateway.gateway),
        TWO_AGENTS,
      );
      initial.sessions.dispose();
      const sessions = createSessionCapability(gateway.gateway, initial.agentSelection);
      onTestFinished(() => sessions.dispose());
      const context = { ...initial, sessions };
      const { sidebar } = await mountSidebarContext(context);
      await sessions.refresh({ agentId: "main", force: true });
      await sidebar.loadMoreSidebarSessions();
      expect(sidebar.findSidebarMenuSessionByKey(stale)).toBeDefined();
      const select = async (agentId: string) => {
        context.agentSelection.set(agentId);
        sidebar.invalidate();
        await settleLitElement(sidebar);
      };
      if (pendingAcrossDeparture) {
        holdOld = true;
        oldRead = sessions.refreshList({
          ...sidebar.sessionData.sidebarContinuation!.scope,
          force: true,
        });
        await oldStarted.promise;
        holdOld = false;
      }
      await select("research");
      await sessions.refresh({ agentId: "research", force: true });
      rows = rows.map((row) => (row.key === stale ? Object.assign({}, row, { key: fresh }) : row));
      holdMain = true;
      request.mockClear();
      try {
        await select("main");
        oldReply.resolve();
        await vi.waitFor(() =>
          expect(
            request.mock.calls.some(
              ([method, value]) =>
                method === "sessions.list" &&
                (value as { excludeSubagentKeys?: boolean })?.excludeSubagentKeys,
            ),
          ).toBe(true),
        );
        expect(sidebar.findSidebarMenuSessionByKey(stale)).toBeUndefined();
        expect(
          sidebar.sessionData.sessionsResult?.sessions.some((row) => row.key === stale),
        ).not.toBe(true);
      } finally {
        oldReply.resolve();
        delayed.resolve();
        await oldRead;
        await vi.waitFor(() => expect(sidebar.sessionData.sessionsLoading).toBe(false));
      }
      await vi.waitFor(() => expect(sidebar.findSidebarMenuSessionByKey(fresh)).toBeDefined());
      expect(sidebar.findSidebarMenuSessionByKey(stale)).toBeUndefined();
      const continued = request.mock.calls.find(
        ([method, value]) =>
          method === "sessions.list" &&
          (value as { excludeSubagentKeys?: boolean })?.excludeSubagentKeys,
      );
      expect(continued?.[1]).toMatchObject({ limit: 400 });
    },
  );

  it.each([false, true])(
    "uses only the roster membership read in roster mode (involvingMe=%s)",
    async (involvingMe) => {
      const viewer = "profile-ada";
      const groups = ["Planning", "Research"];
      const sectionOrder = ["category:Research", "category:Planning"];
      const rows: GatewaySessionRow[] = (
        [
          ["mine", "My project", viewer],
          ["involved", "Shared project", "profile-sam"],
          ["other", "Other project", "profile-sam"],
        ] as const
      ).map(([id, label, ownerId], index) => ({
        key: `agent:main:${id}`,
        agentId: "main",
        sessionId: id,
        kind: "direct",
        label,
        updatedAt: 3 - index,
        lastAssistantMessage: { text: `${label} update`, timestamp: index + 1 },
        owner: { actor: { type: "human", id: ownerId } },
      }));
      let failRoster = false;
      const request = createGatewayRequestMock(async (method, raw) => {
        const params = raw as Record<string, unknown> | undefined;
        if (method === "sessions.list") {
          if (failRoster && params?.source === "agent-roster") {
            throw new Error("Fixture roster unavailable");
          }
          const selected = params?.spawnedBy
            ? []
            : rows.filter(
                (row) =>
                  (!params?.ownerId || row.owner?.actor.id === params.ownerId) &&
                  (!params?.involvingMe || row.key !== "agent:main:other"),
              );
          return {
            ...sessionsResult(selected, 1),
            owners,
            hasMore: false,
            nextOffset: null,
          };
        }
        if (method === "sessions.subscribe") {
          return { subscribed: true };
        }
        if (method === "sessions.groups.list") {
          return { groups: groups.map((name, position) => ({ name, position })), sectionOrder };
        }
        if (method === "sessions.describe") {
          return { session: rows.find((row) => row.key === params?.key) ?? null };
        }
        return {};
      });
      const gateway = createGatewayHarness(createTestGatewayClient(request));
      gateway.publish({
        selfUser: { id: viewer, name: "Ada" },
        hello: {
          ...gateway.gateway.snapshot.hello!,
          features: {
            methods: [
              ...gateway.gateway.snapshot.hello!.features!.methods!,
              "sessions.groups.list",
            ],
          },
        },
      });
      patchSettings({
        gatewayUrl: gateway.gateway.connection.gatewayUrl,
        sidebarAgentsMode: "roster",
      });
      storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, viewer, {
        ownerId: involvingMe ? null : viewer,
        involvingMe,
      });
      const sessions = createTestSessionCapability(gateway.gateway);
      const { sidebar, context, provider } = await mountSidebar(
        gateway.gateway,
        sessions,
        "panel",
        makeBootRoster({
          agents: [{ id: "main", name: "Harbor" }],
        }),
      );
      const plugin = registerSessionPluginAction(context, {
        id: "review",
        label: "Review session",
        placement: "session",
        resolve: ({ session }) => ({ label: `Review ${session?.label}` }),
        run: async () => {},
      });
      const filteredSidebarReads = () =>
        request.mock.calls.flatMap(([method, raw]) => {
          const params = raw as Record<string, unknown> | undefined;
          return method === "sessions.list" &&
            params?.source === "sidebar" &&
            (params.ownerId || params.involvingMe)
            ? [params]
            : [];
        });
      const expectedKeys = involvingMe
        ? ["agent:main:mine", "agent:main:involved"]
        : ["agent:main:mine"];
      const expectRoster = () => {
        expect(sidebar.querySelector(".sidebar-agent-roster__preview")?.textContent).toBe(
          involvingMe ? "Shared project update" : "Other project update",
        );
        expect(sessionKeys(sidebar)).toEqual([]);
      };
      try {
        sidebar.connected = true;
        sidebar.setSessionSortMode("updated");
        await settleLitElement(sidebar);
        await vi.waitFor(expectRoster);
        expect.soft(filteredSidebarReads()).toEqual([]);
        await vi.waitFor(() => expect(sessions.state.groups).toEqual(groups));
        expect.soft(sidebar.knownSessionGroups()).toEqual(groups);
        expect.soft(sidebar.knownSectionOrder()).toEqual(sectionOrder);

        const menuSession = sidebar.findSidebarMenuSessionByKey("agent:main:mine");
        expect(menuSession).toBeDefined();
        sidebar.sidebarMenus.openSessionMenu(menuSession!, 0, 0);
        await settleLitElement(sidebar);
        const menu = await sessionMenu(sidebar);
        expect.soft(menuItemLabels(menu)).toContain("Review My project");
        const groupMenu = await openSubmenu(menu, "Move to group");
        expect.soft(menuItemLabels(groupMenu)).toEqual(expect.arrayContaining(groups));
        sidebar.sidebarMenus.closeSessionMenu();

        sidebar.sidebarAgentsMode = "chip";
        await settleLitElement(sidebar);
        await vi.waitFor(() => expect(sessionKeys(sidebar)).toEqual(expectedKeys));
        expect(filteredSidebarReads().length).toBeGreaterThan(0);
        request.mockClear();

        sidebar.sidebarAgentsMode = "roster";
        await settleLitElement(sidebar);
        await vi.waitFor(expectRoster);
        expect(sidebar.sidebarSessionOwnerFilter()).toEqual({
          ownerId: involvingMe ? null : viewer,
          involvingMe,
        });
        expect.soft(filteredSidebarReads()).toEqual([]);

        failRoster = true;
        await rosterActivityStore(context).refresh();
        await settleLitElement(sidebar);
        expect(sidebar.querySelector(".sidebar-agent-roster__link")).not.toBeNull();
        failRoster = false;
        await rosterActivityStore(context).refresh();
        await settleLitElement(sidebar);
        expect(sidebar.querySelector(".sidebar-agent-roster__link")).toBeNull();
        expectRoster();

        sidebar.setSessionOwnerFilter(null);
        sidebar.sidebarAgentsMode = "chip";
        await settleLitElement(sidebar);
        await vi.waitFor(() => expect(sessionKeys(sidebar)).toEqual(rows.map((row) => row.key)));
        expect(sidebar.knownSessionGroups()).toEqual(groups);
        expect(sidebar.knownSectionOrder()).toEqual(sectionOrder);
      } finally {
        plugin.lifetime.abort();
        provider.remove();
        context.connectionBootstrap.reset();
        sessions.dispose();
      }
    },
  );

  it("shows pending append, blocks repeated activation, and recovers after failure and retry", async () => {
    const keys = Array.from(
      { length: SIDEBAR_SESSION_PAGE_SIZE + 1 },
      (_, i) => "agent:main:thread-" + i,
    );
    const harness = createSessionsHarness("main", keys);
    const first = { ...harness.sessions.state.result!, hasMore: true, nextOffset: keys.length };
    harness.list.mockResolvedValue(first);
    const { sidebar } = await mountSidebar(
      createGateway({} as GatewayBrowserClient),
      harness.sessions,
    );
    await selectFilter(sidebar, "status:all");
    sidebar.activeRouteId = "chat";
    sidebar.sessionKey = keys.at(-1)!;
    await settleLitElement(sidebar);
    const localMore = await pageButton(sidebar, localPagination);
    expect(sidebar.querySelector(pagination)).toBeNull();
    localMore.click();
    await settleLitElement(sidebar);
    expect(sidebar.querySelectorAll("[data-session-key]")).toHaveLength(keys.length);
    const focusedButton = await pageButton(sidebar);
    const button = () => sidebar.querySelector<HTMLButtonElement>(pagination)!;
    focusedButton.focus();
    sidebar.sessionKey = keys.at(-2)!;
    await settleLitElement(sidebar);
    expect(button()).toBe(focusedButton);
    expect(document.activeElement).toBe(focusedButton);
    let pending = createDeferred<typeof first>();
    harness.list.mockClear();
    harness.list.mockImplementation(async () => await pending.promise);
    expect(button().disabled).toBe(false);
    button().click();
    button().click();
    await settleLitElement(sidebar);
    expect(button().disabled).toBe(true);
    expect(button().getAttribute("aria-busy")).toBe("true");
    button().click();
    const repeated = sidebar.sessionData.loadMoreSidebarSessions();
    expect(harness.list).toHaveBeenCalledTimes(1);
    expect(sidebar.querySelectorAll("[data-session-key]")).toHaveLength(keys.length);
    expect(button().textContent).toContain("Loading");
    pending.reject(new Error("Fixture page failed"));
    await repeated;
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    expect(button().textContent).toContain("Load more sessions");
    expect(button().getAttribute("aria-busy")).toBe("false");
    expect(sidebar.textContent).toContain("Fixture page failed");
    pending = createDeferred<typeof first>();
    button().click();
    await settleLitElement(sidebar);
    expect(button().disabled).toBe(true);
    expect(harness.list).toHaveBeenCalledTimes(2);
    pending.resolve({
      ...first,
      hasMore: false,
      nextOffset: keys.length + 1,
      sessions: [{ key: "agent:main:last", kind: "direct", updatedAt: 1 }],
    });
    await vi.waitFor(() => expect(sidebar.querySelector(pagination)).toBeNull());
    expect(sidebar.querySelector('[data-session-key="agent:main:last"]')).not.toBeNull();
  });

  it("does not expand a new grouping when a previous grouping's roster page settles", async () => {
    const keys = Array.from({ length: 40 }, (_, index) => `agent:main:page-${index}`);
    const harness = createSessionsHarness("main", keys);
    harness.list.mockResolvedValue({
      ...harness.sessions.state.result!,
      hasMore: true,
      nextOffset: 40,
    });
    const { sidebar } = await mountSidebar(
      createGateway({} as GatewayBrowserClient),
      harness.sessions,
    );
    await selectFilter(sidebar, "status:all");
    const pending = createDeferred<typeof harness.sessions.state.result>();
    harness.list.mockImplementation(async () => (await pending.promise)!);
    setSessionsGrouping(sidebar.sessionOrganizer, "none");
    await settleLitElement(sidebar);
    const reveal = await pageButton(sidebar, localPagination);
    reveal.click();
    await settleLitElement(sidebar);
    (await pageButton(sidebar)).click();
    setSessionsGrouping(sidebar.sessionOrganizer, "category");
    await settleLitElement(sidebar);
    pending.resolve({
      ...harness.sessions.state.result!,
      hasMore: false,
      nextOffset: 41,
      sessions: [{ key: "agent:main:page-last", kind: "direct", updatedAt: 1 }],
    });
    await vi.waitFor(() => expect(sidebar.querySelector(pagination)).toBeNull());
    expect(
      sidebar.querySelectorAll(".sidebar-session-content .sidebar-recent-session"),
    ).toHaveLength(15);
  });

  it("waits for catalog hydration, refresh, and hidden pages before explaining an empty list", async () => {
    const { sidebar, request, enableCatalog, reply } = await emptyCatalogFixture();
    let pending = createDeferred<SessionsCatalogListResult>();
    reply(() => pending.promise);
    enableCatalog();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("sessions.catalog.list", expect.anything()),
    );
    await expectHint(sidebar);
    const initialScan = pending;
    pending = createDeferred<SessionsCatalogListResult>();
    initialScan.resolve(catalogPage([], "fixture-next"));
    await vi.waitFor(() => expect(sidebar.sessionData.loadingMoreSessionCatalogIds.size).toBe(1));
    await expectHint(sidebar);
    pending.resolve(catalogPage([]));
    await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
    pending = createDeferred<SessionsCatalogListResult>();
    const refresh = sidebar.sessionData.refreshSessionCatalogs();
    await expectHint(sidebar);
    const catalogs = matchingCatalog().catalogs;
    pending.resolve({ catalogs });
    await refresh;
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Catalog conversation"));
    expect(sidebar.textContent).not.toContain(hint);
    sidebar.sessionData.sessionCatalogs = catalogs.map((catalog) =>
      Object.assign({}, catalog, {
        hosts: catalog.hosts.map((host) =>
          Object.assign({}, host, { sessions: [], nextCursor: "fixture-next" }),
        ),
      }),
    );
    sidebar.invalidate();
    await expectHint(sidebar);
  });

  it("settles hidden discovery after a catalog-pending page completes empty", async () => {
    const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
    const pendingPage = catalogPage([]);
    pendingPage.catalogs[0]!.pending = true;
    pendingPage.catalogs[0]!.hosts = [];
    let page = 0;
    reply(async () => (page++ === 0 ? catalogPage([], "fixture-next") : pendingPage));
    enableCatalog();
    await vi.waitFor(() => expect(sidebar.sessionData.sessionCatalogs[0]?.pending).toBe(true));
    await vi.waitFor(() =>
      expect(sidebar.sessionData.sessionCatalogLive.requestGeneration).toBeNull(),
    );
    expect(areSessionCatalogsSettled(sidebar.sessionData)).toBe(false);
    expect(sidebar.sessionData.sessionCatalogs[0]?.hosts[0]?.nextCursor).toBe("fixture-next");
    expect(sidebar.textContent).not.toContain(hint);

    reply(async () => catalogPage([]));
    await sidebar.sessionData.loadMoreSessionCatalog("codex");
    await settleLitElement(sidebar);
    expect(sidebar.sessionData.sessionCatalogs[0]?.pending).toBeUndefined();
    expect(sidebar.sessionData.sessionCatalogs[0]?.hosts[0]?.pending).toBeUndefined();
    expect(sidebar.sessionData.sessionCatalogs[0]?.hosts[0]?.nextCursor).toBeUndefined();
    expect(areSessionCatalogsSettled(sidebar.sessionData)).toBe(true);
    expect(sidebar.textContent).toContain(hint);
  });

  it("keeps the empty-list hint hidden while a catalog host is pending", async () => {
    const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
    const catalog = catalogPage([]).catalogs[0]!;
    catalog.capabilities.archive = false;
    Object.assign(catalog, { id: "fixture", label: "Fixture catalog" });
    Object.assign(catalog.hosts[0]!, {
      hostId: "node:fixture",
      label: "Fixture host",
      kind: "node",
      pending: true,
    });
    reply(async () => ({ catalogs: [catalog] }));
    enableCatalog();
    await sidebar.sessionData.refreshSessionCatalogs();
    await settleLitElement(sidebar);
    expect(sidebar.textContent).not.toContain(hint);
  });

  it.each([
    { mode: "chip", filter: "involving-me", failure: false },
    { mode: "roster", filter: "owner:profile-ada", failure: false },
    { mode: "roster", filter: "owner:profile-ada", failure: true },
  ] as const)(
    "limits settled empty-session feedback to session mode ($mode, $filter, failure=$failure)",
    async ({ mode, filter, failure }) => {
      const { sidebar, context, result, sessions } = await mountRoster(undefined, []);
      await useSidebarMode(sidebar, context, mode);
      if (!failure) {
        for (const status of ["active", "archived", "all"]) {
          await selectStatus(sidebar, status);
        }
        await selectFilter(sidebar, "status:active");
      }
      await selectFilter(sidebar, filter);
      await expectHint(sidebar, mode === "chip");
      if (failure) {
        const pending = createDeferred<never>();
        sessions.list.mockImplementation(async () => await pending.promise);
        const refresh = rosterActivityStore(context).refresh();
        await expectHint(sidebar);
        pending.reject(new Error("Fixture list failed"));
        await refresh;
        await expectHint(sidebar);
      } else {
        if (mode === "chip") {
          expect(sidebar.querySelectorAll("[data-session-section]")).toHaveLength(0);
        }
        for (const status of ["archived", "all"] as const) {
          await selectStatus(sidebar, status);
        }
        await selectFilter(sidebar, "status:active");
        await expectHint(sidebar, mode === "chip");
        if (mode === "roster") {
          result.hasMore = true;
          await rosterActivityStore(context).refresh();
        } else {
          sidebar.sessionData.sessionsResult = {
            ...sidebar.sessionData.sessionsResult!,
            hasMore: true,
          };
          sidebar.invalidate();
        }
        await expectHint(sidebar);
        await selectFilter(sidebar, "owner:");
        await expectHint(sidebar);
      }
    },
  );

  it("reveals an older conversation without paging through hidden workers", async () => {
    const older = "agent:main:older";
    const sibling = "agent:main:sibling";
    const rows = createSessionState("main", [
      "agent:main:current",
      sibling,
      ...Array.from({ length: 438 }, (_, index) => `agent:main:subagent:quiet-${index}`),
      older,
    ]).result.sessions.map((row, index) =>
      Object.assign(row, {
        updatedAt: 1000 - index,
        ...(row.key === sibling ? { category: "Design" } : {}),
        ...(row.key === older ? { spawnedBy: "agent:main:subagent:missing-parent" } : {}),
      }),
    );
    const harness = createSessionsHarness("main", []);
    harness.list.mockImplementation(async (options) => {
      const matching = rows.filter(
        (row) => !options?.excludeSubagentKeys || !isSubagentSessionKey(row.key),
      );
      const offset = options?.offset ?? 0;
      const page = matching.slice(offset, offset + (options?.limit ?? 200));
      const next = offset + page.length;
      return {
        ...sessionsResult(page),
        owners: [...owners],
        hasMore: next < matching.length,
        nextOffset: next < matching.length ? next : null,
      };
    });
    const { sidebar } = await mountSidebar(
      createGateway({} as GatewayBrowserClient),
      harness.sessions,
    );
    await selectFilter(sidebar, "status:all");
    await sidebar.sessionData.refreshSidebarSessions();
    setSessionsGrouping(sidebar.sessionOrganizer, "category");
    sidebar.toggleSection("category:Design");
    await settleLitElement(sidebar);
    harness.list.mockClear();
    (await pageButton(sidebar)).click();
    await vi.waitFor(() =>
      expect(sidebar.querySelector(`[data-session-key="${older}"]`)).not.toBeNull(),
    );
    expect(harness.list).toHaveBeenCalledTimes(1);
    expect(sidebar.sessionData.sessionsResult?.sessions).toHaveLength(201);
    expect(sidebar.collapsedSessionSections.has("category:Design")).toBe(true);
    expect(sidebar.querySelector(`[data-session-key="${sibling}"]`)).toBeNull();
  });

  async function mountPagedSidebar(key: string, client = createTestGatewayClient(() => ({}))) {
    const harness = createSessionsHarness("main", [key]);
    const first = { ...harness.result, hasMore: true, nextOffset: 1 };
    harness.publishList({ result: first });
    const { sidebar } = await mountSidebar(createGateway(client), harness.sessions);
    const button = await pageButton(sidebar);
    return { sidebar, first, button, list: harness.list.mockClear(), harness };
  }

  async function mountWorkerPage() {
    const parent = "agent:main:project";
    const worker = {
      key: "agent:main:subagent:review",
      kind: "direct",
      spawnedBy: parent,
    } as const;
    const child = {
      key: "agent:main:dashboard:notes",
      kind: "direct",
      spawnedBy: worker.key,
    } as const;
    const describeWorker = vi.fn().mockResolvedValue({ session: worker });
    const client = createTestGatewayClient((method, params) =>
      method === "sessions.describe" && asOptionalRecord(params)?.key === worker.key
        ? describeWorker()
        : {},
    );
    const page = await mountPagedSidebar(parent, client);
    return { ...page, parent, worker, child, describeWorker };
  }

  it("keeps an already visible chat while its worker lookup retries", async () => {
    const { sidebar, first, list, harness, child, describeWorker } = await mountWorkerPage();
    const visible = () => sidebar.visibleSessionRowsInOrder().map((row) => row.key);
    const prefix = [...first.sessions, child];
    harness.publishList({ result: { ...sessionsResult(prefix), hasMore: true, nextOffset: 2 } });
    expect(visible()).toContain(child.key);
    const failed = new GatewayRequestError({
      code: "UNAVAILABLE",
      message: "Busy",
      retryable: true,
      retryAfterMs: 7_000,
    });
    describeWorker.mockRejectedValue(failed);
    list.mockResolvedValue({
      ...sessionsResult([...prefix, { key: "agent:main:older", kind: "direct" }]),
      hasMore: false,
      nextOffset: null,
    });
    vi.useFakeTimers();
    await sidebar.sessionData.loadMoreSidebarSessions();
    const during = visible();
    await vi.advanceTimersByTimeAsync(7_001);
    expect(describeWorker).toHaveBeenCalledTimes(2);
    expect(during).toContain(child.key);
    expect(visible()).toContain(child.key);
  });

  it("paces a page of distinct missing worker parents", async () => {
    const hold = createDeferred();
    const second = createDeferred();
    const describeWorker = vi.fn(() => second.promise).mockReturnValueOnce(hold.promise);
    const client = createTestGatewayClient((method) =>
      method === "sessions.describe" ? describeWorker() : {},
    );
    const { sidebar, list } = await mountPagedSidebar("agent:main:project", client);
    const children = Array.from({ length: 200 }, (_, i) => ({
      key: `agent:main:dashboard:notes-${i}`,
      kind: "direct" as const,
      spawnedBy: `agent:main:subagent:review-${i}`,
    }));
    list.mockResolvedValue({ ...sessionsResult(children), hasMore: false, nextOffset: null });
    try {
      await sidebar.sessionData.loadMoreSidebarSessions();
      await settleLitElement(sidebar);
      await sidebar.sessionData.context.connectionBootstrap.run({}, () => Promise.resolve());
      expect(describeWorker).toHaveBeenCalledOnce();
      hold.resolve();
      await vi.waitFor(() => expect(describeWorker).toHaveBeenCalledTimes(2));
    } finally {
      sidebar.sessionData.resetSessionList();
      hold.resolve();
      second.resolve();
    }
  });

  it("only skips hidden cron rows when paging", async () => {
    const { sidebar, list, first } = await mountPagedSidebar("agent:main:project");
    const job = { key: "agent:main:cron:weekly", kind: "direct" as const };
    const older = { key: "agent:main:older", kind: "direct" as const };
    list.mockImplementation(async (query) => ({
      ...sessionsResult([...first.sessions, ...(query?.excludeCron ? [] : [job]), older]),
      hasMore: false,
      nextOffset: null,
    }));
    await sidebar.loadMoreSidebarSessions();
    expect(list).toHaveBeenCalledOnce();
    expect(list.mock.lastCall?.[0]?.excludeCron).toBe(true);
    expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).toContain(older.key);
    setSessionsShowCron(sidebar.sessionOrganizer, true);
    await vi.waitFor(() =>
      expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).toContain(job.key),
    );
  });

  it("skips a duplicate page but stops at a new chat waiting for its worker", async () => {
    const { sidebar, first, list, child, describeWorker } = await mountWorkerPage();
    const lookup = createDeferred();
    describeWorker.mockReturnValueOnce(lookup.promise);
    list
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...sessionsResult([child]), hasMore: true, nextOffset: 2 })
      .mockResolvedValue({ ...sessionsResult([]), hasMore: false, nextOffset: null });
    const offsets = () => list.mock.calls.map(([query]) => query?.offset ?? 0);
    try {
      await sidebar.loadMoreSidebarSessions();
      expect(describeWorker).toHaveBeenCalledOnce();
      expect(offsets()).toEqual([0, 1]);
      expect(sidebar.sessionData.sessionsResult?.nextOffset).toBe(2);
      await sidebar.loadMoreSidebarSessions();
      expect(offsets()).toEqual([0, 1, 2]);
    } finally {
      lookup.resolve();
    }
  });

  it("rechecks a paged chat when the primary refresh drops its worker", async () => {
    const { sidebar, first, list, harness, parent, worker, child, describeWorker } =
      await mountWorkerPage();
    harness.publishList({ result: sessionsResult([...first.sessions, worker]) });
    list.mockResolvedValue({
      ...sessionsResult([...first.sessions, child]),
      hasMore: false,
      nextOffset: null,
    });
    const children = () =>
      sidebar.findSidebarMenuSessionByKey(parent)?.children.map((row) => row.key);
    await sidebar.sessionData.loadMoreSidebarSessions();
    await sidebar.sessionData.refreshSidebarSessions();
    expect(children()).toContain(child.key);
    expect(describeWorker).not.toHaveBeenCalled();
    harness.publishList({ result: first });
    await vi.waitFor(() => expect(children()).toContain(child.key));
    expect(describeWorker).toHaveBeenCalledOnce();
    expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).not.toContain(child.key);
  });

  it("waits for recovery when the next sidebar page is temporarily unavailable", async () => {
    const { first, button, list } = await mountPagedSidebar("agent:main:current");
    vi.useFakeTimers();
    list
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(
        new GatewayRequestError({
          code: "UNAVAILABLE",
          message: "Preparing sessions",
          retryable: true,
          retryAfterMs: 7_000,
          details: { code: "agent-database-inspection-pending", agentId: "main" },
        }),
      )
      .mockResolvedValue({ ...first, hasMore: false, nextOffset: null });
    button.click();
    await vi.advanceTimersByTimeAsync(6_999);
    expect(list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("shows a promoted chat without looking up its former worker parent", async () => {
    const worker = "agent:main:subagent:review";
    const key = "agent:main:dashboard:promoted";
    const lookup = createDeferred();
    const request = vi.fn((method: string) =>
      method === "sessions.describe" ? lookup.promise : {},
    );
    const { sidebar, first, list } = await mountPagedSidebar(
      "agent:main:current",
      createTestGatewayClient(request),
    );
    list.mockResolvedValue({
      ...sessionsResult([
        ...first.sessions,
        { key, kind: "direct", spawnedBy: worker, sidebarRoot: true },
      ]),
      hasMore: false,
      nextOffset: null,
    });
    await sidebar.sessionData.loadMoreSidebarSessions();
    expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).toContain(key);
    expect(request).not.toHaveBeenCalledWith("sessions.describe", { key: worker });
    lookup.resolve();
  });

  it("publishes the page and cursor while a hidden worker lookup stalls and fails", async () => {
    const lookup = createDeferred();
    const worker = "agent:main:subagent:pending";
    const child = "agent:main:dashboard:waiting";
    const older = "agent:main:older";
    const client = createTestGatewayClient((method, params) =>
      method === "sessions.describe" && asOptionalRecord(params)?.key === worker
        ? lookup.promise
        : {},
    );
    const { sidebar, first, list } = await mountPagedSidebar("agent:main:current", client);
    list.mockResolvedValue({
      ...sessionsResult([
        ...first.sessions,
        { key: child, kind: "direct", spawnedBy: worker },
        { key: older, kind: "direct" },
      ]),
      hasMore: true,
      nextOffset: 3,
    });
    const paging = sidebar.sessionData.loadMoreSidebarSessions();
    const checkPage = () => {
      expect(sidebar.sessionData.sessionsResult?.nextOffset).toBe(3);
      const keys = sidebar.visibleSessionRowsInOrder().map((row) => row.key);
      expect(keys).toContain(older);
      expect(keys).not.toContain(child);
    };
    await vi.waitFor(checkPage);
    lookup.reject(
      new GatewayRequestError({ code: "UNAVAILABLE", message: "Busy", retryable: true }),
    );
    await settleLitElement(sidebar);
    expect(await paging).toBe(true);
    checkPage();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it.each([false, true, "append"] as const)(
    "nests an older conversation through a worker omitted from the sidebar page (retry=%s)",
    async (retry) => {
      const { parent, child, describeWorker, sidebar, first, button, list } =
        await mountWorkerPage();
      if (retry) {
        describeWorker.mockRejectedValueOnce(
          new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Busy",
            retryable: true,
            retryAfterMs: 7_000,
          }),
        );
      }
      list.mockResolvedValue({
        ...sessionsResult([...first.sessions, child, { key: "agent:main:older", kind: "direct" }]),
        hasMore: retry === "append",
        nextOffset: retry === "append" ? 3 : null,
      });
      vi.useFakeTimers();
      button.click();
      if (retry) {
        await vi.advanceTimersByTimeAsync(1_000);
        if (retry === "append") {
          list.mockResolvedValue({
            ...sessionsResult([{ key: "agent:main:later", kind: "direct" }]),
            hasMore: false,
            nextOffset: null,
          });
          await sidebar.sessionData.loadMoreSidebarSessions();
        }
        await vi.advanceTimersByTimeAsync(5_999);
        expect(describeWorker).toHaveBeenCalledOnce();
        expect(sidebar.sessionData.sessionsResult?.nextOffset).toBeNull();
        expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).not.toContain(child.key);
        await vi.advanceTimersByTimeAsync(1);
      }
      await vi.waitFor(() =>
        expect(
          sidebar.findSidebarMenuSessionByKey(parent)?.children.map((row) => row.key),
        ).toContain(child.key),
      );
      expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).not.toContain(child.key);
      expect(list).toHaveBeenCalledTimes(retry === "append" ? 2 : 1);
    },
  );
});
