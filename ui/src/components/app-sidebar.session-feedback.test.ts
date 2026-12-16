/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import type { SessionsCatalogListResult } from "../../../packages/gateway-protocol/src/index.ts";
import { SESSION_LIST_EXCLUDE_SUBAGENT_KEYS } from "../../../packages/gateway-protocol/src/server-capabilities.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import { type GatewayBrowserClient, GatewayRequestError } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { makeBootRoster } from "../app/bootstrap.test-support.ts";
import { patchSettings } from "../app/settings.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { sessionMenu } from "../test-helpers/app-sidebar-cases/multi-select-support.ts";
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
import { pageSidebarSessions } from "./app-sidebar-session-paging.ts";
import {
  SIDEBAR_SESSION_PAGE_SIZE,
  storeSidebarSessionOwnerFilter,
} from "./app-sidebar-session-types.ts";
import { areSessionCatalogsSettled } from "./session-data-catalog.ts";
import "./app-sidebar.tsx";
import {
  setSessionsGrouping,
  setSessionsShowCron,
  setSessionsShowSystem,
} from "./session-organizer-menu.runtime.ts";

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
        expect(sessionKeys(sidebar)).toEqual(expectedKeys);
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
    const repeated = sidebar.loadMoreSidebarSessions();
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

  const parent = "agent:main:project";
  const worker = { key: "agent:main:subagent:review", kind: "direct", spawnedBy: parent } as const;
  const child = {
    key: "agent:main:dashboard:notes",
    kind: "direct",
    spawnedBy: worker.key,
  } as const;
  const busy = new GatewayRequestError({
    code: "UNAVAILABLE",
    message: "Busy",
    retryable: true,
    retryAfterMs: 7_000,
  });
  const page = (rows: GatewaySessionRow[], nextOffset: number | null = null) => ({
    ...sessionsResult(rows),
    hasMore: nextOffset !== null,
    nextOffset,
  });

  const ada = { id: "profile-ada", name: "Ada" };
  async function mountPagedSidebar(selfUser: typeof ada | null = null) {
    const harness = createSessionsHarness("main", [parent]);
    const first = page(harness.result.sessions, 1);
    harness.publishList({ result: first });
    const describeWorker = vi.fn().mockResolvedValue({ session: worker });
    const connection = createGatewayHarness(
      createTestGatewayClient((method, params) =>
        method === "sessions.describe" ? describeWorker(asOptionalRecord(params)?.key) : {},
      ),
    );
    const hello = connection.gateway.snapshot.hello!;
    connection.publish({
      selfUser,
      hello: {
        ...hello,
        features: { ...hello.features, capabilities: [SESSION_LIST_EXCLUDE_SUBAGENT_KEYS] },
      },
    });
    const { sidebar } = await mountSidebar(connection.gateway, harness.sessions);
    const button = await pageButton(sidebar);
    return {
      sidebar,
      first,
      button,
      list: harness.list.mockClear(),
      harness,
      connection,
      describeWorker,
      visible: () => sidebar.visibleSessionRowsInOrder().map((row) => row.key),
      children: () => sidebar.findSidebarMenuSessionByKey(parent)?.children.map((row) => row.key),
    };
  }

  it("keeps an already visible chat while its worker lookup retries", async () => {
    const { sidebar, first, list, harness, visible, describeWorker } = await mountPagedSidebar();
    const prefix = [...first.sessions, child];
    harness.publishList({ result: page(prefix, 2) });
    expect(visible()).toContain(child.key);
    describeWorker.mockRejectedValue(busy);
    list.mockResolvedValue(page([...prefix, { key: "agent:main:older", kind: "direct" }]));
    vi.useFakeTimers();
    await sidebar.loadMoreSidebarSessions();
    expect(visible()).toContain(child.key);
    await vi.advanceTimersByTimeAsync(7_001);
    expect(describeWorker).toHaveBeenCalledTimes(2);
    harness.publishList({ result: first });
    expect(visible()).toContain(child.key);
  });

  it("keeps older and owned chats while showing and hiding pages of scheduled jobs", async () => {
    const { sidebar, list, harness } = await mountPagedSidebar(ada);
    const rows = (prefix: string, length: number) =>
      Array.from({ length }, (_, i) => ({
        key: "agent:main:" + prefix + i,
        kind: "direct" as const,
      }));
    const chats = rows("item-", 600);
    const jobs = rows("cron:job-", 400);
    const owned = chats.slice(-60);
    const hold = createDeferred();
    harness.publishList({ result: page(owned, 200) });
    list.mockImplementation(async (query) => {
      const all = query?.excludeCronKeys ? chats : [...jobs, ...chats];
      if (query?.excludeCronKeys === false) {
        await hold.promise;
      }
      const offset = query?.offset ?? 0;
      const limit = query?.limit ?? 200;
      const end = offset + limit;
      return {
        ...page(all.slice(offset, end), end < all.length ? end : null),
        totalCount: all.length,
        offset,
        limitApplied: limit,
      };
    });
    const shown = (row: GatewaySessionRow) => sidebar.findSidebarMenuSessionByKey(row.key);
    await sidebar.loadMoreSidebarSessions();
    expect(list).toHaveBeenCalledOnce();
    expect(shown(chats[199]!)).toBeDefined();
    setSessionsShowCron(sidebar.sessionOrganizer, true);
    try {
      await vi.waitFor(() => expect(list.mock.lastCall?.[0]?.excludeCronKeys).toBe(false));
      expect(shown(chats[199]!)).toBeDefined();
    } finally {
      hold.resolve();
    }
    await vi.waitFor(() => expect(sidebar.sessionData.sessionsResult?.nextOffset).toBe(600));
    expect(shown(jobs[0]!)).toBeDefined();
    expect(shown(chats[199]!)).toBeDefined();
    setSessionsShowCron(sidebar.sessionOrganizer, false);
    await vi.waitFor(() => expect(sidebar.sessionData.sessionsResult?.nextOffset).toBe(200));
    expect(shown(jobs[0]!)).toBeUndefined();
    expect(list.mock.lastCall?.[0]?.limit).toBe(200);
    expect(shown(owned[59]!)).toBeDefined();
  });

  it.each(["active", "all"])(
    "requests fresh membership when toggling back during a pending prefix read (%s)",
    async (status) => {
      const { sidebar, list, first } = await mountPagedSidebar();
      if (status === "all") {
        list.mockResolvedValue(first);
        await selectFilter(sidebar, "status:all");
        await sidebar.sessionData.refreshSidebarSessions();
      } else {
        list.mockResolvedValueOnce(first);
        await pageSidebarSessions(sidebar.sessionData);
      }
      const pending = createDeferred<typeof first>();
      list
        .mockClear()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue({ ...first, hasMore: false, nextOffset: null });
      const refresh =
        status === "all"
          ? pageSidebarSessions(sidebar.sessionData)
          : sidebar.sessionData.context.sessions.refreshList({
              ...sidebar.sessionData.sidebarContinuation!.scope,
              force: true,
            });
      try {
        await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
        setSessionsShowCron(sidebar.sessionOrganizer, true);
        await vi.waitFor(() => expect(sidebar.sessionData.sessionsResult?.hasMore).toBe(false));
        setSessionsShowCron(sidebar.sessionOrganizer, false);
        await vi.waitFor(() =>
          expect(sidebar.sessionData.sidebarContinuation?.scope.excludeCronKeys).toBe(true),
        );
      } finally {
        pending.resolve(first);
        await refresh;
      }
      expect(sidebar.sessionData.sessionsResult?.nextOffset).toBeNull();
      expect(list.mock.calls.map(([q]) => q?.excludeCronKeys)).toEqual([true, false, true]);
    },
  );

  it("bounds missing worker lookups per disclosure and reuses them after a usage update", async () => {
    const { sidebar, list, describeWorker, connection, harness, first, children } =
      await mountPagedSidebar();
    const rows = Array.from({ length: 200 }, (_, i) => ({
      ...child,
      key: child.key + i,
      spawnedBy: worker.key + i,
    }));
    const held = createDeferred();
    describeWorker.mockImplementation(async (key: string) => {
      await held.promise;
      return { session: { ...worker, key } };
    });
    const direct = { key: "agent:main:direct", kind: "direct" as const };
    harness.publishList({ result: page([...first.sessions, ...rows.slice(0, 30)], 31) });
    list.mockResolvedValue(page([...rows, direct]));
    vi.useFakeTimers();
    try {
      await sidebar.loadMoreSidebarSessions();
      await vi.advanceTimersByTimeAsync(0);
      expect(describeWorker).toHaveBeenCalledOnce();
    } finally {
      held.resolve();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(describeWorker).toHaveBeenCalledTimes(SIDEBAR_SESSION_PAGE_SIZE);
    expect(list).toHaveBeenCalledOnce();
    expect(sidebar.findSidebarMenuSessionByKey(direct.key)).toBeDefined();
    const step = SIDEBAR_SESSION_PAGE_SIZE;
    for (let count = step; count < rows.length; count += step) {
      expect(sidebar.sessionData.sessionsResult?.hasMore).toBe(true);
      describeWorker.mockClear();
      await sidebar.loadMoreSidebarSessions();
      await vi.advanceTimersByTimeAsync(0);
      expect(describeWorker).toHaveBeenCalledTimes(Math.min(step, rows.length - count));
      if (count === 2 * step) {
        const restored = rows[count]!.key;
        expect(children()).toContain(restored);
        const undo = harness.sessions.beginArchive(restored, undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(children()).not.toContain(restored);
        undo!();
        await vi.advanceTimersByTimeAsync(0);
        expect(children()).toContain(restored);
      }
    }
    expect(list).toHaveBeenCalledOnce();
    expect(sidebar.sessionData.sessionsResult?.hasMore).toBe(false);
    connection.publishEvent("chat.metadata.changed", { agentId: "other", usageUpdatedAt: 10 });
    describeWorker.mockClear();
    list.mockClear();
    await sidebar.sessionData.refreshSidebarSessions();
    await vi.advanceTimersByTimeAsync(0);
    expect(list.mock.calls.some(([q]) => q?.excludeSubagentKeys)).toBe(true);
    expect(describeWorker).not.toHaveBeenCalled();
  });

  it.each([null, "profile-ada"])(
    "looks up workers only as their children become visible (%s)",
    async (ownerId) => {
      const { sidebar, first, harness, list, describeWorker } = await mountPagedSidebar();
      setSessionsGrouping(sidebar.sessionOrganizer, "none");
      setSessionsShowSystem(sidebar.sessionOrganizer, false);
      const archiving = { ...child, key: child.key + "-undo", spawnedBy: worker.key + "-undo" };
      if (ownerId) {
        list.mockResolvedValue(first);
        sidebar.setSessionOwnerFilter(ownerId);
        await settleLitElement(sidebar);
        await sidebar.sessionData.refreshSidebarSessions();
        expect(list.mock.lastCall?.[0]?.ownerId).toBe(ownerId);
        list.mockClear();
      } else {
        harness.publishList({ result: page([...first.sessions, archiving], 2) });
      }
      expect(describeWorker).not.toHaveBeenCalled();
      const undo = harness.sessions.beginArchive(archiving.key, undefined);
      expect(harness.sessions.archiveVisibility(archiving.key)).toBe("pending");
      const snoozed = {
        ...child,
        key: child.key + "-later",
        spawnedBy: worker.key + "-later",
        snoozedUntil: Date.now() + 6000,
      };
      const system = {
        ...child,
        key: child.key + "-system",
        spawnedBy: worker.key + "-system",
        createdActor: { type: "system" as const, id: "test-system" },
      };
      list.mockResolvedValue(page([archiving, snoozed, system, child]));
      describeWorker.mockImplementation((key: string) => ({ session: { ...worker, key } }));
      vi.useFakeTimers();
      await sidebar.loadMoreSidebarSessions();
      await vi.advanceTimersByTimeAsync(0);
      expect(describeWorker.mock.calls).toEqual([[worker.key]]);
      undo!();
      await vi.advanceTimersByTimeAsync(0);
      expect(describeWorker).toHaveBeenLastCalledWith(archiving.spawnedBy);
      setSessionsShowSystem(sidebar.sessionOrganizer, true);
      await vi.advanceTimersByTimeAsync(100);
      expect(describeWorker).toHaveBeenLastCalledWith(system.spawnedBy);
      await vi.advanceTimersByTimeAsync(6000);
      expect(describeWorker).toHaveBeenLastCalledWith(snoozed.spawnedBy);
      expect(describeWorker).toHaveBeenCalledTimes(4);
      expect(list).toHaveBeenCalledOnce();
    },
  );

  it("skips a duplicate page but stops at a new chat waiting for its worker", async () => {
    const { sidebar, first, list, describeWorker } = await mountPagedSidebar();
    const lookup = createDeferred();
    describeWorker.mockReturnValueOnce(lookup.promise);
    list
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page([child], 2))
      .mockResolvedValue(page([]));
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

  it.each(["a paged", "an owned"])(
    "rechecks %s chat when the primary refresh drops its worker",
    async (source) => {
      const owned = source === "an owned";
      const { sidebar, first, list, harness, children, describeWorker } = await mountPagedSidebar(
        owned ? ada : null,
      );
      const primary = owned ? [child, ...first.sessions] : first.sessions;
      harness.publishList({ result: sessionsResult([...primary, worker]) });
      list.mockResolvedValue(owned ? first : page([...first.sessions, child]));
      await pageSidebarSessions(sidebar.sessionData);
      await sidebar.sessionData.refreshSidebarSessions();
      expect(children()).toContain(child.key);
      expect(describeWorker).not.toHaveBeenCalled();
      const pending = createDeferred<{ session: typeof worker }>();
      describeWorker.mockReturnValueOnce(pending.promise);
      harness.publishList({ result: owned ? page(primary, 1) : first });
      try {
        expect(children()).toContain(child.key);
        await vi.waitFor(() => expect(describeWorker).toHaveBeenCalledOnce());
        expect(children()).toContain(child.key);
      } finally {
        pending.resolve({ session: worker });
      }
      await settleLitElement(sidebar);
      expect(children()).toContain(child.key);
      expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).not.toContain(child.key);
    },
  );

  it("rechecks a paged chat after a list change without a session key", async () => {
    const { sidebar, first, list, children, describeWorker, connection } =
      await mountPagedSidebar();
    list.mockResolvedValue(page([...first.sessions, child]));
    await sidebar.loadMoreSidebarSessions();
    await vi.waitFor(() => expect(children()).toContain(child.key));
    describeWorker.mockResolvedValue({ session: { ...worker, archived: true } });
    connection.publishEvent("sessions.changed", { reason: "update", agentId: "main" });
    await sidebar.sessionData.refreshSidebarSessions();
    await vi.waitFor(() => expect(children()).not.toContain(child.key));
    expect(sidebar.visibleSessionRowsInOrder().map((row) => row.key)).toContain(child.key);
  });

  it("updates a paged chat when a hidden worker above its parent is archived", async () => {
    const { sidebar, first, list, children, describeWorker, connection } =
      await mountPagedSidebar();
    const outer = { ...worker, key: "agent:main:subagent:outer", sessionId: "outer", updatedAt: 1 };
    const inner = { ...worker, spawnedBy: outer.key };
    describeWorker.mockImplementation(async (key: string) => ({
      session: key === outer.key ? outer : inner,
    }));
    list.mockResolvedValue(page([...first.sessions, child]));
    await sidebar.loadMoreSidebarSessions();
    await vi.waitFor(() => expect(children()).toContain(child.key));
    const visible = () => sidebar.visibleSessionRowsInOrder().map((row) => row.key);
    const patch = (session: GatewaySessionRow) =>
      connection.publishEvent("sessions.changed", {
        sessionKey: outer.key,
        reason: "patch",
        session,
        ancestorSessions: first.sessions,
      });
    const archived = { ...outer, archived: true, updatedAt: 2 };
    describeWorker.mockResolvedValue({ session: archived });
    patch(archived);
    await vi.waitFor(() => expect(visible()).toContain(child.key));
    expect(children()).not.toContain(child.key);
    const higher = { ...worker, key: "agent:main:subagent:higher" };
    const restored = { ...outer, archived: false, updatedAt: 3, spawnedBy: higher.key };
    const pending = createDeferred<{ session: typeof higher }>();
    describeWorker.mockImplementation(async (key: string) =>
      key === higher.key ? pending.promise : { session: restored },
    );
    try {
      patch(restored);
      await vi.waitFor(() => expect(describeWorker).toHaveBeenCalledWith(higher.key));
      expect(visible()).toContain(child.key);
    } finally {
      pending.resolve({ session: higher });
    }
    await vi.waitFor(() => expect(children()).toContain(child.key));
  });

  it("keeps a resolved parent through a schedule change and rechecks an overlapping refresh", async () => {
    const { sidebar, first, list, children, describeWorker, connection } =
      await mountPagedSidebar();
    list.mockResolvedValue(page([...first.sessions, child]));
    await sidebar.loadMoreSidebarSessions();
    await vi.waitFor(() => expect(children()).toContain(child.key));
    const pending = createDeferred<{ session: GatewaySessionRow }>();
    describeWorker.mockReturnValueOnce(pending.promise);
    connection.publishEvent("chat.metadata.changed", { sessionKey: worker.key });
    list
      .mockResolvedValueOnce(
        page([...first.sessions, { key: "agent:main:cron:weekly", kind: "direct" }], 2),
      )
      .mockResolvedValueOnce(page([child]));
    try {
      setSessionsShowCron(sidebar.sessionOrganizer, true);
      await vi.waitFor(() => expect(list.mock.lastCall?.[0]?.offset).toBe(2));
      await vi.waitFor(() => expect(describeWorker).toHaveBeenCalledTimes(2));
      expect.soft(children()).toContain(child.key);
      await sidebar.sessionData.context.sessions.refreshList({
        ...sidebar.sessionData.sidebarContinuation!.scope,
        force: true,
      });
    } finally {
      pending.resolve({ session: { ...worker, spawnedBy: "agent:main:stale" } });
    }
    await vi.waitFor(() => {
      expect(describeWorker).toHaveBeenCalledTimes(3);
      expect(children()).toContain(child.key);
    });
  });

  it("shows a paged archived chat without looking up its worker", async () => {
    const { sidebar, first, list, visible, describeWorker } = await mountPagedSidebar();
    const archived = { ...first.sessions[0]!, archived: true };
    list.mockResolvedValue(page([archived], 1));
    await selectFilter(sidebar, "status:archived");
    await sidebar.sessionData.refreshSidebarSessions();
    list.mockResolvedValue(page([archived, { ...child, archived: true }]));
    await sidebar.loadMoreSidebarSessions();
    await settleLitElement(sidebar);
    expect(visible()).toContain(child.key);
    expect(describeWorker).not.toHaveBeenCalled();
  });

  it("waits for recovery when the next sidebar page is temporarily unavailable", async () => {
    const { sidebar, first, button, list } = await mountPagedSidebar();
    const older = { key: "agent:main:older", kind: "direct" as const };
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
      .mockResolvedValue(page([older]));
    button.click();
    await vi.advanceTimersByTimeAsync(6_999);
    expect(list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(3);
    expect(sidebar.findSidebarMenuSessionByKey(older.key)).toBeDefined();
  });

  it("looks up an owned chat's worker only when its category stops placing it", async () => {
    const { sidebar, first, harness, list, visible, describeWorker } = await mountPagedSidebar(ada);
    setSessionsGrouping(sidebar.sessionOrganizer, "category");
    const owned = { ...child, category: "Design" };
    const root = {
      ...child,
      key: child.key + "-root",
      sidebarRoot: true,
      spawnedBy: worker.key + "-other",
    };
    harness.publishList({ result: page([owned, root, ...first.sessions], 1) });
    await settleLitElement(sidebar);
    list.mockClear().mockResolvedValue(first);
    await pageSidebarSessions(sidebar.sessionData);
    await settleLitElement(sidebar);
    expect(visible()).toEqual(expect.arrayContaining([owned.key, root.key]));
    expect(describeWorker).not.toHaveBeenCalled();
    setSessionsGrouping(sidebar.sessionOrganizer, "none");
    await vi.waitFor(() => expect(describeWorker).toHaveBeenCalledWith(worker.key));
    expect(describeWorker).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledOnce();
  });

  it.each(["category", "none"] as const)(
    "reveals a delayed older chat in a full %s section",
    async (grouping) => {
      const { sidebar, harness, list, visible, children, describeWorker } =
        await mountPagedSidebar();
      setSessionsGrouping(sidebar.sessionOrganizer, grouping);
      const count = grouping === "category" ? 15 : 30;
      const rows = Array.from({ length: count }, (_, index) => ({
        key: index ? "agent:main:inbox-" + index : parent,
        kind: "direct" as const,
        updatedAt: 100 - index,
      }));
      harness.publishList({ result: page(rows, count) });
      list.mockResolvedValue(page([...rows, { ...child, updatedAt: 1 }]));
      describeWorker.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
      expect(visible()).toHaveLength(count);
      vi.useFakeTimers();
      await sidebar.loadMoreSidebarSessions();
      await vi.advanceTimersByTimeAsync(6999);
      expect(visible()).not.toContain(child.key);
      await vi.advanceTimersByTimeAsync(1);
      expect(describeWorker).toHaveBeenCalledTimes(2);
      expect.soft(visible()).toContain(child.key);
      await vi.advanceTimersByTimeAsync(7000);
      expect(children()).toContain(child.key);
      expect(visible()).not.toContain(child.key);
      expect(list).toHaveBeenCalledOnce();
    },
  );
});
