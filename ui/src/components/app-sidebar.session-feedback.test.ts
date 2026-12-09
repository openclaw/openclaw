/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import type { SessionsCatalogListResult } from "../../../packages/gateway-protocol/src/index.ts";
import { isSubagentSessionRow } from "../../../src/shared/session-list-visibility.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { makeBootRoster } from "../app/bootstrap.test-support.ts";
import { patchSettings } from "../app/settings.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { prepareSessionRefreshOptions } from "../lib/sessions/session-list-query.ts";
import {
  openContextMenu,
  sessionMenu,
} from "../test-helpers/app-sidebar-cases/multi-select-support.ts";
import {
  mountRoster,
  owners,
  selectFilter,
  sessionKeys,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import {
  catalogPage,
  createGateway,
  createGatewayHarness,
  createSessionsHarness,
  createSessionState,
  mountSidebar,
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
import { setSessionsGrouping } from "./session-organizer-menu.runtime.ts";

const hint = "No active sessions match this filter";
const pagination = ".sidebar-session-pagination--roster button";
type Roster = Awaited<ReturnType<typeof mountRoster>>;
const localPageButton = (sidebar: HTMLElement) =>
  vi.waitFor(() => {
    const button = sidebar.querySelector<HTMLButtonElement>(
      '[data-session-section="ungrouped"] button[aria-label="Show more"]',
    );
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

// Roster mode renders the owner filter from the roster's own list. Let that first
// load settle so the Filter & sort owner picker is not replaced while in use.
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
    const localMore = await localPageButton(sidebar);
    expect(sidebar.querySelector(pagination)).toBeNull();
    localMore.click();
    await settleLitElement(sidebar);
    expect(sidebar.querySelectorAll("[data-session-key]")).toHaveLength(keys.length);
    await vi.waitFor(() => expect(sidebar.querySelector(pagination)).not.toBeNull());
    const button = () => sidebar.querySelector<HTMLButtonElement>(pagination)!;
    const focusedButton = button();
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
    button().click(); // The owner is already pending before the renderer applies disabled.
    await settleLitElement(sidebar);
    expect(button().disabled).toBe(true);
    expect(button().getAttribute("aria-busy")).toBe("true");
    button().click();
    await sidebar.sessionData.loadMoreSidebarSessions();
    expect(harness.list).toHaveBeenCalledTimes(1);
    expect(sidebar.querySelectorAll("[data-session-key]")).toHaveLength(keys.length);
    expect(button().textContent).toContain("Loading");
    pending.reject(new Error("Fixture page failed"));
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    expect(button().textContent).toContain("Show more");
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
    // Flat view may auto-load the visible page before the click; either path
    // must wait on this pending page.
    const pending = createDeferred<typeof harness.sessions.state.result>();
    harness.list.mockImplementation(async () => (await pending.promise)!);
    setSessionsGrouping(sidebar.sessionOrganizer, "none");
    await settleLitElement(sidebar);
    // Reveal the held flat page before activating its remote continuation.
    const reveal = await localPageButton(sidebar);
    reveal.click();
    await settleLitElement(sidebar);
    sidebar.querySelector<HTMLButtonElement>(pagination)!.click();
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

  async function pagedSidebar(
    rows: GatewaySessionRow[],
    involvingMe = false,
    hidden?: "first" | "all",
  ) {
    const transport = {
      rows,
      pause: undefined as Promise<void> | undefined,
      reads: [] as Array<{ count: number; offset: number; excludeSubagents: boolean }>,
      sampledAt: 2000,
    };
    const request = createGatewayRequestMock(async (method, raw) => {
      const options = asOptionalRecord(raw) ?? {};
      if (method === "sessions.subscribe") {
        return { subscribed: true };
      }
      if (method === "sessions.groups.list") {
        return { names: [], groups: [], sectionOrder: [] };
      }
      if (method === "sessions.describe") {
        return { session: transport.rows.find((row) => row.key === options.key) ?? null };
      }
      if (method !== "sessions.list") {
        throw new Error(`Unexpected sidebar request: ${method}`);
      }
      await transport.pause;
      const matching = transport.rows
        .filter(
          (row) =>
            (!options.spawnedBy || row.spawnedBy === options.spawnedBy) &&
            (!options.excludeSubagents || !isSubagentSessionRow(row.key, row)),
        )
        .toSorted((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
      const offset = typeof options.offset === "number" ? options.offset : 0;
      const limit = typeof options.limit === "number" ? options.limit : 200;
      const snapshotAt = ++transport.sampledAt;
      const page = matching
        .slice(offset, offset + limit)
        .map((row) => Object.assign({}, row, { snapshotAt }));
      const next = offset + page.length;
      if (!options.spawnedBy) {
        transport.reads.push({
          count: page.length,
          offset,
          excludeSubagents: options.excludeSubagents === true,
        });
      }
      return {
        ...sessionsResult(page, snapshotAt),
        owners,
        hasMore: next < matching.length,
        nextOffset: next < matching.length ? next : null,
      };
    });
    const gateway = createGatewayHarness(createTestGatewayClient(request));
    gateway.publish({ selfUser: { id: "profile-ada", name: "Ada" } });
    patchSettings({ gatewayUrl: gateway.gateway.connection.gatewayUrl, sidebarAgentsMode: "chip" });
    storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, "profile-ada", {
      ownerId: null,
      involvingMe,
    });
    const sessions = createTestSessionCapability(gateway.gateway);
    if (hidden) {
      const observe = sessions.observeList.bind(sessions);
      vi.spyOn(sessions, "observeList").mockImplementation((scope, onChange) =>
        observe(scope, (snapshot) =>
          onChange(
            scope.excludeSubagents &&
              snapshot.pagination &&
              (hidden === "all" || snapshot.pagination.hasMore)
              ? { ...snapshot, result: null }
              : snapshot,
          ),
        ),
      );
    }
    await sessions.refreshList({
      agentId: "main",
      source: "sidebar",
      rowMode: "sidebar",
      limit: 200,
    });
    const mounted = await mountSidebar(gateway.gateway, sessions);
    mounted.sidebar.connected = true;
    setSessionsGrouping(mounted.sidebar.sessionOrganizer, "category");
    await mounted.sidebar.sessionData.refreshSidebarSessions();
    await settleLitElement(mounted.sidebar);
    transport.reads = [];
    const more = (section: string) =>
      mounted.sidebar.querySelector<HTMLButtonElement>(
        `[data-session-section="${section}"] button[aria-label="Show more"]`,
      );
    return { ...mounted, gateway: gateway.gateway, sessions, transport, more };
  }

  it.each([
    { label: "Inbox", workers: true },
    { label: "Other", workers: true },
    { label: "late workers", workers: true },
    { label: "no workers", workers: false },
    { label: "hidden first", workers: true, hidden: "first" as const },
    { label: "hidden all", workers: true, hidden: "all" as const },
    { label: "concurrent groups", workers: true },
    { label: "missing ancestry", workers: true },
  ])("finds older rows without wasted paging ($label)", async ({ label, workers, hidden }) => {
    const parent = "agent:main:current";
    const older = "agent:main:dashboard:00000003-1659-4000-8000-000000000001";
    const sibling = "agent:main:sibling";
    const olderSibling = "agent:main:older-sibling";
    const worker = workers
      ? "agent:main:subagent:active"
      : "agent:main:dashboard:00000006-1659-4000-8000-000000000001";
    const lateWorker = "agent:main:subagent:late";
    const grandchild = "agent:main:persistent-grandchild";
    const late = label === "late workers";
    const ancestry = label === "missing ancestry";
    const concurrent = label === "concurrent groups";
    const category = label === "Other" ? undefined : "Inbox";
    const keys = [
      parent,
      sibling,
      ...Array.from({ length: late ? 198 : 0 }, (_, i) => `agent:main:conversation-${i}`),
      worker,
      ...Array.from(
        { length: workers ? 438 : 398 },
        (_, i) => `agent:main:${workers ? "subagent:" : ""}quiet-${i}`,
      ),
      ...(ancestry ? [lateWorker, grandchild] : []),
      ...(concurrent ? [olderSibling] : []),
      ...Array.from({ length: hidden ? 199 : 0 }, (_, i) => `agent:main:outside-${i}`),
      older,
    ];
    const rows = createSessionState("main", keys).result.sessions.map((row, i) =>
      Object.assign(row, {
        updatedAt: 1000 - i,
        ...(row.key === parent || row.key === older ? { category } : {}),
        ...(row.key === sibling || row.key === olderSibling ? { category: "Design" } : {}),
        ...(row.key === parent
          ? { childSessions: [worker, ...(ancestry ? [lateWorker] : [])] }
          : {}),
        ...(row.key === lateWorker ? { spawnedBy: parent, childSessions: [grandchild] } : {}),
        ...(row.key === grandchild ? { spawnedBy: lateWorker, category: "Inbox" } : {}),
        ...(row.key === worker
          ? { spawnedBy: parent, status: "running" as const, hasActiveRun: true }
          : {}),
      }),
    );
    const { sidebar, gateway, sessions, transport, more } = await pagedSidebar(rows, false, hidden);
    const section = category ? "category:" + category : "ungrouped";
    const siblings = () =>
      Array.from(
        sidebar.querySelectorAll('[data-session-section="category:Design"] [data-session-key]'),
        (row) => row.getAttribute("data-session-key"),
      );
    expect(siblings()).toEqual([sibling]);
    expect(more(section)).not.toBeNull();
    const gate = createDeferred();
    if (concurrent) {
      transport.pause = gate.promise;
    }
    more(section)!.click();
    if (concurrent) {
      more("category:Design")!.click();
      gate.resolve();
    }
    await vi.waitFor(() => {
      expect(more(section)).toBeNull();
      const rowScope = hidden === "all" ? "" : `[data-session-section="${section}"] `;
      expect(sidebar.querySelector(`${rowScope}[data-session-key="${older}"]`) === null).toBe(
        hidden === "all",
      );
    });
    expect(siblings()).toEqual(concurrent ? [sibling, olderSibling] : [sibling]);
    expect(sidebar.reconciledSidebarZone().sessionRows.get(parent)?.runningChildCount).toBe(1);
    expect(transport.reads.reduce((sum, read) => sum + read.count, 0)).toBeLessThanOrEqual(
      late ? 401 : hidden ? 202 : !workers ? 202 : concurrent || ancestry ? 4 : 3,
    );
    expect(sessions.state.result?.sessions).toHaveLength(late ? 400 : !workers ? 402 : 200);
    if (hidden) {
      expect(
        transport.reads.filter((read) => read.excludeSubagents).map((read) => read.offset),
      ).toEqual([0, 200]);
    }
    if (hidden === "all") {
      expect(sidebar.querySelectorAll('button[aria-label="Show more"]')).toHaveLength(0);
    }
    if (ancestry) {
      expect(sidebar.querySelector(`[data-session-key="${grandchild}"]`)).not.toBeNull();
    }
    if (label === "Inbox") {
      transport.reads = [];
      transport.rows = rows.map((row) =>
        row.key === older
          ? { ...row, category: undefined, spawnedBy: lateWorker }
          : row.key === parent
            ? { ...row, childSessions: [worker, lateWorker] }
            : row,
      );
      transport.rows.push({
        ...rows[2]!,
        key: lateWorker,
        sessionId: `session:${lateWorker}`,
        spawnedBy: parent,
        status: "done",
        hasActiveRun: false,
      });
      await sessions.refreshList({
        ...prepareSessionRefreshOptions(
          sidebar.sessionData.sessionListQuery("main"),
          gateway.snapshot,
        ),
        excludeSubagents: true,
        force: true,
      });
      await vi.waitFor(() => {
        const roots = sidebar.reconciledSidebarZone().sessionRows;
        expect(
          roots.has(older) || roots.get(parent)?.children.some((row) => row.key === older),
        ).toBe(true);
      });
      expect(transport.reads.every((read) => read.excludeSubagents)).toBe(true);
      await sessions.refreshList({ agentId: "main", force: true });
      await vi.waitFor(() => {
        const roots = sidebar.reconciledSidebarZone().sessionRows;
        expect(roots.has(older)).toBe(false);
        expect(roots.get(parent)?.children.some((row) => row.key === older)).toBe(true);
      });
    }
  });

  it.each([false, true])(
    "publishes older rows to existing readers (involvingMe=%s)",
    async (involvingMe) => {
      const parent = "agent:main:current";
      const older = "agent:main:older";
      const keys = [
        parent,
        "agent:main:sibling",
        ...Array.from({ length: 220 }, (_, i) => `agent:main:subagent:${i}`),
        older,
        "agent:main:older-group",
      ];
      const rows = createSessionState("main", keys).result.sessions.map((row, i) =>
        Object.assign(row, {
          updatedAt: 1000 - i,
          label: row.key === older ? "Older conversation" : row.key,
          category:
            row.key === parent || row.key === older
              ? "Inbox"
              : row.key === "agent:main:sibling"
                ? "Design"
                : row.key === "agent:main:older-group"
                  ? "Older only"
                  : undefined,
          owner: { actor: { type: "human" as const, id: "profile-ada" } },
          ...(row.key.includes(":subagent:") ? { spawnedBy: parent } : {}),
        }),
      );
      const { sidebar, context, sessions, more } = await pagedSidebar(rows, involvingMe);
      more("category:Inbox")!.click();
      await vi.waitFor(() =>
        expect(sidebar.querySelector(`[data-session-key="${older}"]`)).not.toBeNull(),
      );
      expect(sessions.state.result?.sessions.some((row) => row.key === older)).toBe(false);
      if (involvingMe) {
        sidebar.sessionData.sessionCatalogs = catalogPage([
          { threadId: "older-thread", sessionKey: older, name: "Older conversation" },
        ]).catalogs;
        sidebar.invalidate();
        await settleLitElement(sidebar);
        expect(
          sidebar.querySelector(`[data-session-key="${older}"][data-catalog-session-key]`),
        ).not.toBeNull();
      } else {
        const plugin = registerSessionPluginAction(context, {
          id: "review",
          label: "Review session",
          placement: "session",
          resolve: ({ session }) => ({ label: `Review ${session?.label}` }),
          run: async () => {},
        });
        try {
          openContextMenu(sidebar, older);
          await settleLitElement(sidebar);
          const menu = await sessionMenu(sidebar);
          expect(menuItemLabels(menu)).toContain("Review Older conversation");
          expect(menuItemLabels(await openSubmenu(menu, "Move to group"))).toEqual(
            expect.arrayContaining(["Inbox", "Older only"]),
          );
        } finally {
          plugin.lifetime.abort();
        }
      }
    },
  );
});
