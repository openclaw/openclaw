/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import type { SessionsCatalogListResult } from "../../../packages/gateway-protocol/src/index.ts";
import { SESSION_LIST_EXCLUDE_SUBAGENT_KEYS } from "../../../packages/gateway-protocol/src/server-capabilities.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import { type GatewayBrowserClient, GatewayRequestError } from "../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { makeBootRoster } from "../app/bootstrap.test-support.ts";
import { patchSettings } from "../app/settings.ts";
import { rosterActivityStore } from "../lib/agents/roster-activity-store.ts";
import { announceCatalogSessionContinued } from "../lib/sessions/catalog-key.ts";
import { projectSessionGroupId } from "../lib/sessions/grouping.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { sessionMenu } from "../test-helpers/app-sidebar-cases/multi-select-support.ts";
import {
  mountRoster,
  owners,
  selectFilter,
  session as rosterSession,
  sessionKeys,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import {
  catalogErrorPage,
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
import {
  SIDEBAR_SESSION_PAGE_SIZE,
  storeSidebarSessionOwnerFilter,
} from "./app-sidebar-session-types.ts";
import { areSessionCatalogsSettled } from "./session-data-catalog.ts";
import { loadSidebarPagination } from "./session-data-events.ts";
import "./app-sidebar.tsx";
import {
  setSessionsGrouping,
  setSessionsShowCron,
  setSessionsShowSystem,
} from "./session-organizer-menu.runtime.ts";

const hint = "No active sessions match this filter";
const localPagination = '[data-session-section="ungrouped"] button[aria-label="Show more"]';
const pagination = ".sidebar-session-pagination--roster button";
const catalogMore = '[data-session-catalog-load-more="codex"]';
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
    await vi.waitFor(() => expect(button().disabled).toBe(true));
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
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    expect((await pageButton(sidebar, catalogMore)).disabled).toBe(false);
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
  });

  it("follows standalone catalog activity through idle and resumed work", async () => {
    const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
    const working = matchingCatalog();
    working.catalogs[0]!.hosts[0]!.sessions[0]!.status = "active";
    const idle = matchingCatalog();
    idle.catalogs[0]!.hosts[0]!.sessions[0]!.status = "idle";
    const indicator = () =>
      sidebar.querySelector("[data-catalog-session-key].session-row-host--running");
    reply(async () => working);
    enableCatalog();
    await vi.waitFor(() => expect(indicator()?.textContent).toContain("Catalog conversation"));
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    expect(indicator()?.textContent).toContain("Catalog conversation");
    reply(async () => idle);
    await sidebar.sessionData.refreshSessionCatalogs();
    await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
    expect(sidebar.textContent).not.toContain("Catalog conversation");
    sidebar.toggleRunningSessions();
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Catalog conversation"));
    expect(indicator()).toBeNull();
    sidebar.toggleRunningSessions();
    await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
    reply(async () => working);
    await sidebar.sessionData.refreshSessionCatalogs();
    await vi.waitFor(() => expect(indicator()?.textContent).toContain("Catalog conversation"));
  });

  it("settles both recovered pages without losing a session continued during Retry", async () => {
    const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
    const first = matchingCatalog();
    first.catalogs[0]!.hosts[0]!.nextCursor = "older";
    const second = matchingCatalog();
    Object.assign(second.catalogs[0]!.hosts[0]!.sessions[0]!, {
      threadId: "worker",
      status: "active",
      name: "Original work",
    });
    reply(async () => first);
    enableCatalog();
    await pageButton(sidebar, catalogMore);
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    reply(async () => second);
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Original work"));
    reply(async () => catalogErrorPage("Discovery failed"));
    await sidebar.sessionData.refreshSessionCatalogs();
    await vi.waitFor(() =>
      expect(sidebar.querySelector(catalogMore)?.textContent).toContain("Retry"),
    );
    const replay = createDeferred<SessionsCatalogListResult>();
    const refreshed = structuredClone(first);
    refreshed.catalogs[0]!.hosts[0]!.sessions[0]!.name = "Updated conversation";
    const read = vi.fn().mockResolvedValueOnce(refreshed).mockReturnValueOnce(replay.promise);
    reply(read);
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    announceCatalogSessionContinued({
      catalogId: "codex",
      hostId: "gateway:local",
      threadId: "fixture-thread",
      agentId: "main",
      sessionKey: "agent:main:continued",
    });
    const last = structuredClone(second);
    last.catalogs[0]!.hosts[0]!.sessions[0]!.name = "Recovered work";
    replay.resolve(last);
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Recovered work"));
    expect(sidebar.textContent).not.toContain("Original work");
    expect(sidebar.querySelector(catalogMore)).toBeNull();
    sidebar.toggleRunningSessions();
    const link = () => sidebar.querySelector('[data-session-key="agent:main:continued"] a');
    await vi.waitFor(() => expect(link()?.textContent).toContain("Updated conversation"));
    expect(link()?.getAttribute("href")).toBe("/chat/main/continued");
  });

  it("finds working catalog chats beyond an idle page and retries without losing loaded matches", async () => {
    const { sidebar, request, enableCatalog, reply } = await emptyCatalogFixture();
    const first = matchingCatalog();
    first.catalogs[0]!.hosts[0]!.nextCursor = "page-2";
    reply(async () => first);
    enableCatalog();
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Catalog conversation"));
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    expect(sidebar.textContent).not.toContain("Catalog conversation");
    const next = createDeferred<SessionsCatalogListResult>();
    reply(() => next.promise);
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "sessions.catalog.list",
        expect.objectContaining({ catalogId: "codex", cursors: { "gateway:local": "page-2" } }),
      ),
    );
    expect((await pageButton(sidebar, catalogMore)).disabled).toBe(true);
    await expectHint(sidebar);
    const page = matchingCatalog();
    const host = page.catalogs[0]!.hosts[0]!;
    host.nextCursor = "page-3";
    Object.assign(host.sessions[0]!, {
      threadId: "working",
      name: "Working chat",
      status: "running",
    });
    next.resolve(page);
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Working chat"));
    reply(async () => {
      throw new Error("Page failed");
    });
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() =>
      expect(sidebar.querySelector(catalogMore)?.textContent).toContain("Retry"),
    );
    expect(sidebar.textContent).toContain("Working chat");
    expect(sidebar.textContent).not.toContain("Catalog conversation");
    reply(async () => catalogPage([]));
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() => expect(sidebar.querySelector(catalogMore)).toBeNull());
    expect(sidebar.textContent).toContain("Working chat");
    expect(sidebar.querySelectorAll("[data-catalog-session-key]")).toHaveLength(1);
    expect(sidebar.textContent).not.toContain(hint);
  });

  it("replays an exhausted catalog window before replacing its last running chat on Retry", async () => {
    const { sidebar, request, enableCatalog, reply } = await emptyCatalogFixture();
    const first = matchingCatalog();
    first.catalogs[0]!.hosts[0]!.nextCursor = "older";
    const last = matchingCatalog();
    Object.assign(last.catalogs[0]!.hosts[0]!.sessions[0]!, {
      threadId: "last",
      name: "Working on the last page",
      status: "running",
    });
    reply(async () => first);
    enableCatalog();
    await pageButton(sidebar, catalogMore);
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    reply(async () => last);
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Working on the last page"));
    expect(sidebar.querySelector(catalogMore)).toBeNull();

    reply(async () => catalogErrorPage("Discovery failed"));
    await sidebar.sessionData.refreshSessionCatalogs();
    const retry = await pageButton(sidebar, catalogMore);
    expect(retry.textContent).toContain("Retry");
    const refreshed = matchingCatalog();
    refreshed.catalogs[0]!.hosts[0]!.nextCursor = "fresh-older";
    const replay = createDeferred<SessionsCatalogListResult>();
    const read = vi.fn().mockResolvedValueOnce(refreshed).mockReturnValueOnce(replay.promise);
    reply(read);
    retry.click();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenLastCalledWith(
      "sessions.catalog.list",
      expect.objectContaining({
        hostIds: ["gateway:local"],
        cursors: { "gateway:local": "fresh-older" },
      }),
    );
    expect(sidebar.textContent).toContain("Working on the last page");
    replay.resolve(catalogErrorPage("Replay failed"));
    await vi.waitFor(() => expect(retry.disabled).toBe(false));
    expect(sidebar.textContent).toContain("Working on the last page");

    const updated = structuredClone(last);
    updated.catalogs[0]!.hosts[0]!.sessions[0]!.name = "Recovered last page";
    reply(vi.fn().mockResolvedValueOnce(refreshed).mockResolvedValueOnce(updated));
    retry.click();
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Recovered last page"));
    expect(sidebar.querySelector(catalogMore)).toBeNull();
    expect(sidebar.querySelectorAll("[data-catalog-session-key]")).toHaveLength(1);
  });

  it.each(["refresh", "append"])(
    "retries the failed %s with two loaded pages and a third available",
    async (operation) => {
      const { sidebar, request, enableCatalog, reply } = await emptyCatalogFixture();
      const first = matchingCatalog();
      first.catalogs[0]!.hosts[0]!.nextCursor = "second";
      first.catalogs[0]!.hosts[0]!.sessions[0]!.status = "running";
      reply(async () => first);
      enableCatalog();
      await pageButton(sidebar, catalogMore);
      sidebar.toggleRunningSessions();
      await expectHint(sidebar);
      const second = matchingCatalog();
      second.catalogs[0]!.hosts[0]!.nextCursor = "third";
      Object.assign(second.catalogs[0]!.hosts[0]!.sessions[0]!, {
        threadId: "older",
        name: "Older build",
        status: "running",
      });
      reply(async () => second);
      (await pageButton(sidebar, catalogMore)).click();
      await vi.waitFor(() => expect(sidebar.textContent).toContain("Older build"));
      reply(async () => catalogErrorPage("Temporarily unavailable"));
      if (operation === "refresh") {
        await sidebar.sessionData.refreshSessionCatalogs();
      } else {
        (await pageButton(sidebar, catalogMore)).click();
      }
      await vi.waitFor(() =>
        expect(sidebar.querySelector(catalogMore)?.textContent).toContain("Retry"),
      );
      expect(sidebar.textContent).toContain("Catalog conversation");
      expect(sidebar.textContent).toContain("Older build");
      const refreshed = matchingCatalog();
      refreshed.catalogs[0]!.hosts[0]!.nextCursor = "fresh-second";
      const last = structuredClone(second);
      delete last.catalogs[0]!.hosts[0]!.nextCursor;
      last.catalogs[0]!.hosts[0]!.sessions[0]!.name = "Updated build";
      request.mockClear();
      reply(
        operation === "refresh"
          ? vi.fn().mockResolvedValueOnce(refreshed).mockResolvedValueOnce(last)
          : async () => catalogPage([]),
      );
      (await pageButton(sidebar, catalogMore)).click();
      await vi.waitFor(() => expect(sidebar.querySelector(catalogMore)).toBeNull());
      const reads = request.mock.calls
        .filter(([method]) => method === "sessions.catalog.list")
        .map(([, params]) => asOptionalRecord(params)?.cursors);
      if (operation === "refresh") {
        expect(reads).toEqual([undefined, { "gateway:local": "fresh-second" }]);
        expect(sidebar.textContent).not.toContain("Catalog conversation");
        expect(sidebar.textContent).toContain("Updated build");
      } else {
        expect(reads).toEqual([{ "gateway:local": "third" }]);
        expect(sidebar.textContent).toContain("Catalog conversation");
        expect(sidebar.textContent).toContain("Older build");
      }
    },
  );

  it.each(["DISCOVERY_TRUNCATED", "FILTER_PARTIAL"])(
    "keeps the %s explanation while paging a healthy host",
    async (code) => {
      const { sidebar, request, enableCatalog, reply } = await emptyCatalogFixture();
      const first = matchingCatalog();
      const hosts = first.catalogs[0]!.hosts;
      hosts[0]!.nextCursor = "local-next";
      const warning = "Some sessions were omitted. Search by exact ID.";
      hosts.push({
        ...hosts[0]!,
        hostId: "node:remote",
        kind: "node",
        nextCursor: undefined,
        sessions: [],
        error: { code, message: warning },
      });
      reply(async () => first);
      enableCatalog();
      await pageButton(sidebar, catalogMore);
      sidebar.toggleRunningSessions();
      await expectHint(sidebar);
      const more = await pageButton(sidebar, catalogMore);
      expect(more.textContent).toContain("Show more");
      expect(sidebar.textContent).toContain(warning);
      const older = matchingCatalog();
      Object.assign(older.catalogs[0]!.hosts[0]!.sessions[0]!, {
        threadId: "older",
        name: "Older build",
        status: "running",
      });
      reply(async () => older);
      more.click();
      await vi.waitFor(() => expect(sidebar.textContent).toContain("Older build"));
      expect(request).toHaveBeenCalledWith(
        "sessions.catalog.list",
        expect.objectContaining({
          hostIds: ["gateway:local"],
          cursors: { "gateway:local": "local-next" },
        }),
      );
      expect(sidebar.textContent).toContain(warning);
      expect(sidebar.querySelector(catalogMore)).toBeNull();
    },
  );

  it("can page a healthy sibling before retrying an unavailable host at its failed cursor", async () => {
    const { sidebar, request, enableCatalog, reply } = await emptyCatalogFixture();
    const first = matchingCatalog();
    const hosts = first.catalogs[0]!.hosts;
    hosts[0]!.nextCursor = "local-next";
    const remote = {
      ...hosts[0]!,
      hostId: "node:remote",
      kind: "node" as const,
      nextCursor: "remote-next",
    };
    hosts.push(remote);
    reply(async () => first);
    enableCatalog();
    await pageButton(sidebar, catalogMore);
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    const page = catalogPage([], "local-last");
    page.catalogs[0]!.hosts.push({
      ...remote,
      sessions: [],
      error: { code: "UNAVAILABLE", message: "Remote page failed" },
    });
    reply(async () => page);
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() =>
      expect(sidebar.querySelector(catalogMore)?.textContent).toContain("Retry"),
    );
    const more = Array.from(
      sidebar.querySelectorAll<HTMLButtonElement>(".sidebar-session-catalog-load-more"),
    ).find((button) => button.textContent?.includes("Show more"));
    expect(more).toBeDefined();
    const last = matchingCatalog();
    Object.assign(last.catalogs[0]!.hosts[0]!.sessions[0]!, {
      threadId: "last",
      name: "Last local build",
      status: "running",
    });
    request.mockClear();
    reply(async () => last);
    more!.click();
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Last local build"));
    const recovered = catalogPage([]);
    recovered.catalogs[0]!.hosts[0]!.hostId = remote.hostId;
    reply(async () => recovered);
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() => expect(sidebar.querySelector(catalogMore)).toBeNull());
    expect(
      request.mock.calls
        .filter(([method]) => method === "sessions.catalog.list")
        .map(([, params]) => asOptionalRecord(params)?.cursors),
    ).toEqual([{ "gateway:local": "local-last" }, { "node:remote": "remote-next" }]);
  });

  it("retains Retry if a tab is hidden before the expanded window can be replayed", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
      const first = matchingCatalog();
      const host = first.catalogs[0]!.hosts[0]!;
      host.nextCursor = "older";
      host.sessions[0]!.status = "active";
      reply(async () => first);
      enableCatalog();
      await pageButton(sidebar, catalogMore);
      sidebar.toggleRunningSessions();
      await expectHint(sidebar);
      reply(async () => catalogPage([]));
      (await pageButton(sidebar, catalogMore)).click();
      await vi.waitFor(() => expect(sidebar.querySelector(catalogMore)).toBeNull());
      reply(async () => catalogErrorPage("Discovery failed"));
      await sidebar.sessionData.refreshSessionCatalogs();
      const fresh = matchingCatalog();
      fresh.catalogs[0]!.hosts[0]!.nextCursor = "updated";
      const pending = createDeferred<SessionsCatalogListResult>();
      const read = vi.fn().mockReturnValueOnce(pending.promise);
      reply(read);
      const retry = await pageButton(sidebar, catalogMore);
      retry.click();
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      visibility.mockReturnValue("hidden");
      pending.resolve(fresh);
      await vi.waitFor(() => expect(sidebar.sessionData.loadingMoreSessionCatalogIds.size).toBe(0));
      await settleLitElement(sidebar);
      expect(sidebar.textContent).toContain("Catalog conversation");
      expect(sidebar.querySelector(catalogMore)?.textContent).toContain("Retry");
      expect(read).toHaveBeenCalledOnce();
      visibility.mockReturnValue("visible");
      reply(vi.fn().mockResolvedValueOnce(fresh).mockResolvedValueOnce(catalogPage([])));
      await sidebar.sessionData.refreshSessionCatalogs();
      await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
      expect(sidebar.textContent).not.toContain("Catalog conversation");
      expect(sidebar.querySelector(catalogMore)).toBeNull();
    } finally {
      visibility.mockRestore();
    }
  });

  it.each([false, true])(
    "checks a missing retry target against full discovery (inventory unavailable: %s)",
    async (unavailable) => {
      const { sidebar, enableCatalog, reply, request } = await emptyCatalogFixture();
      const first = matchingCatalog();
      const host = first.catalogs[0]!.hosts[0]!;
      Object.assign(host, { hostId: "node:remote", kind: "node", label: "Remote" });
      host.sessions[0]!.status = "active";
      reply(async () => first);
      enableCatalog();
      await vi.waitFor(() => expect(sidebar.textContent).toContain("Catalog conversation"));
      sidebar.toggleRunningSessions();
      await expectHint(sidebar);
      const failed = structuredClone(first);
      Object.assign(failed.catalogs[0]!.hosts[0]!, {
        sessions: [],
        error: { code: "UNAVAILABLE", message: "No response" },
      });
      reply(async () => failed);
      await sidebar.sessionData.refreshSessionCatalogs();
      const targeted = catalogPage([]);
      targeted.catalogs[0]!.hosts = [];
      const scan = matchingCatalog();
      Object.assign(scan.catalogs[0]!.hosts[0]!.sessions[0]!, {
        name: "Local work",
        status: "active",
      });
      if (unavailable) {
        scan.catalogs[0]!.hosts.push({
          hostId: "node:registry",
          label: "Paired nodes",
          kind: "node",
          connected: false,
          sessions: [],
          error: { code: "NODE_LIST_FAILED", message: "Unavailable" },
        });
      }
      reply(vi.fn().mockResolvedValueOnce(targeted).mockResolvedValueOnce(scan));
      request.mockClear();
      (await pageButton(sidebar, catalogMore)).click();
      await vi.waitFor(() => expect(sidebar.textContent).toContain("Local work"));
      const reads = request.mock.calls.filter(([method]) => method === "sessions.catalog.list");
      expect(reads).toHaveLength(2);
      expect(reads[0]![1]).toMatchObject({ hostIds: ["node:remote"] });
      expect(reads[1]![1]).not.toHaveProperty("hostIds");
      expect(reads[1]![1]).not.toHaveProperty("cursors");
      expect(sidebar.textContent?.includes("Catalog conversation")).toBe(unavailable);
      expect(Boolean(sidebar.querySelector(catalogMore))).toBe(unavailable);
    },
  );

  it("announces the failed host and retries it without spending a healthy host's cursor", async () => {
    const { sidebar, request, enableCatalog, reply } = await emptyCatalogFixture();
    const first = matchingCatalog();
    const hosts = first.catalogs[0]!.hosts;
    hosts[0]!.nextCursor = "local-next";
    hosts[0]!.sessions[0]!.status = "running";
    const remote = {
      hostId: "node:remote",
      label: "Remote",
      kind: "node" as const,
      connected: true,
    };
    hosts.push({
      ...remote,
      sessions: [],
      error: { code: "NODE_INVOKE_FAILED", message: "Read failed: token=fixture-only" },
    });
    reply(async () => first);
    enableCatalog();
    await pageButton(sidebar, catalogMore);
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    const retry = await pageButton(sidebar, catalogMore);
    expect(retry.textContent).toContain("Retry");
    const notice = () =>
      sidebar.querySelector('.sidebar-session-empty-hint[role="status"]')?.textContent;
    expect(notice()).toContain("Codex · Remote: Read failed");
    expect(notice()).not.toContain("fixture-only");
    const recovered = matchingCatalog();
    const host = recovered.catalogs[0]!.hosts[0]!;
    Object.assign(host, remote);
    Object.assign(host.sessions[0]!, {
      threadId: "remote",
      name: "Remote build",
      status: "running",
    });
    reply(async () => recovered);
    retry.click();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "sessions.catalog.list",
        expect.objectContaining({ catalogId: "codex", hostIds: ["node:remote"] }),
      ),
    );
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Remote build"));
    expect(notice()).toBeUndefined();
    expect(sidebar.textContent).toContain("Catalog conversation");
    const more = await pageButton(sidebar, catalogMore);
    expect(more.textContent).toContain("Show more");
    reply(async () => catalogPage([]));
    more.click();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "sessions.catalog.list",
        expect.objectContaining({
          hostIds: ["gateway:local"],
          cursors: { "gateway:local": "local-next" },
        }),
      ),
    );
    await vi.waitFor(() => expect(sidebar.querySelector(catalogMore)).toBeNull());
    expect(sidebar.querySelectorAll("[data-catalog-session-key]")).toHaveLength(2);
  });

  it("rediscovers paired nodes before continuing a healthy host after inventory failure", async () => {
    const { sidebar, request, enableCatalog, reply } = await emptyCatalogFixture();
    const first = matchingCatalog();
    const catalog = first.catalogs[0]!;
    const local = catalog.hosts[0]!;
    local.nextCursor = "local-next";
    local.sessions[0]!.status = "running";
    catalog.hosts.push({
      hostId: "node:registry",
      kind: "node",
      label: "Paired nodes",
      connected: false,
      sessions: [],
      error: { code: "NODE_LIST_FAILED", message: "Unavailable" },
    });
    reply(async () => first);
    enableCatalog();
    await pageButton(sidebar, catalogMore);
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    const retry = await pageButton(sidebar, catalogMore);
    expect(retry.textContent).toContain("Retry");
    const recovered = matchingCatalog();
    recovered.catalogs[0]!.hosts = [
      local,
      {
        hostId: "node:found",
        kind: "node",
        label: "Remote",
        connected: true,
        sessions: [{ ...local.sessions[0]!, threadId: "remote", name: "Remote build" }],
      },
    ];
    reply(async () => recovered);
    request.mockClear();
    retry.click();
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Remote build"));
    const reads = () => request.mock.calls.filter(([method]) => method === "sessions.catalog.list");
    expect(reads()).toHaveLength(1);
    expect(reads()[0]![1]).not.toHaveProperty("hostIds");
    expect(reads()[0]![1]).not.toHaveProperty("cursors");
    expect(sidebar.textContent).toContain("Catalog conversation");
    const more = await pageButton(sidebar, catalogMore);
    expect(more.textContent).toContain("Show more");
    reply(async () => catalogPage([]));
    more.click();
    await vi.waitFor(() => expect(sidebar.querySelector(catalogMore)).toBeNull());
    expect(reads()[1]![1]).toMatchObject({
      hostIds: ["gateway:local"],
      cursors: { "gateway:local": "local-next" },
    });
    expect(sidebar.querySelectorAll("[data-catalog-session-key]")).toHaveLength(2);
  });

  it.each(["absent", "visible"])(
    "enables an out-of-scope host's retained cursor with a %s sibling",
    async (sibling) => {
      const { sidebar, enableCatalog, reply, request, gatewayHarness } =
        await emptyCatalogFixture();
      const unowned = [{ threadId: "unowned", name: "Unrelated session" }];
      const pending = catalogPage(unowned, "page-2");
      pending.catalogs[0]!.hosts[0]!.pending = true;
      if (sibling === "visible") {
        pending.catalogs[0]!.hosts.push({
          ...matchingCatalog().catalogs[0]!.hosts[0]!,
          hostId: "node:other",
          kind: "node",
          label: "Other",
        });
      }
      reply(async () => pending);
      sidebar.toggleRunningSessions();
      enableCatalog();
      await vi.waitFor(() =>
        expect(sidebar.sessionData.sessionCatalogLive.requestGeneration).toBeNull(),
      );
      expect((await pageButton(sidebar, catalogMore)).disabled).toBe(true);
      const params = request.mock.calls.find(([method]) => method === "sessions.catalog.list")?.[1];
      const progressId = asOptionalRecord(params)?.progressId;
      expect(progressId).toEqual(expect.any(String));
      const next = matchingCatalog();
      next.catalogs[0]!.hosts[0]!.sessions[0]!.status = "running";
      reply(async () => next);
      gatewayHarness.publishEvent("sessions.catalog.host", {
        agentId: "main",
        progressId,
        catalog: catalogPage(unowned, "page-2").catalogs[0],
      });
      await settleLitElement(sidebar);
      const button = await pageButton(sidebar, catalogMore);
      expect(button.disabled).toBe(false);
      expect(button.textContent).toContain("Show more");
      expect(sidebar.textContent).not.toContain("Unrelated session");
      expect(sidebar.textContent).not.toContain("Catalog conversation");
      button.click();
      await vi.waitFor(() => expect(sidebar.textContent).toContain("Catalog conversation"));
      expect(request).toHaveBeenCalledWith(
        "sessions.catalog.list",
        expect.objectContaining({
          hostIds: ["gateway:local"],
          cursors: { "gateway:local": "page-2" },
        }),
      );
    },
  );

  it("keeps a ready cursor usable while a different catalog host is pending", async () => {
    const { sidebar, enableCatalog, reply, request } = await emptyCatalogFixture();
    const first = matchingCatalog();
    const hosts = first.catalogs[0]!.hosts;
    hosts[0]!.nextCursor = "page-2";
    hosts.push({
      ...hosts[0]!,
      hostId: "node:other",
      kind: "node",
      sessions: [],
      nextCursor: undefined,
      pending: true,
    });
    reply(async () => first);
    enableCatalog();
    await pageButton(sidebar, catalogMore);
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    reply(async () => catalogPage([]));
    (await pageButton(sidebar, catalogMore)).click();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "sessions.catalog.list",
        expect.objectContaining({
          hostIds: ["gateway:local"],
          cursors: { "gateway:local": "page-2" },
        }),
      ),
    );
    await expectHint(sidebar);
  });

  it.each(["FILTER_PARTIAL", "UNAVAILABLE"])(
    "announces %s once before retrying a fresh catalog in Running sessions",
    async (code) => {
      const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
      const failed = catalogPage([]);
      const catalog = failed.catalogs[0]!;
      catalog.requiresFreshList = true;
      catalog.error = { code, message: "Incomplete catalog" };
      if (code === "UNAVAILABLE") {
        catalog.hosts[0]!.error = { ...catalog.error };
      }
      reply(async () => failed);
      enableCatalog();
      await pageButton(sidebar, catalogMore);
      sidebar.toggleRunningSessions();
      await expectHint(sidebar);
      const retry = await pageButton(sidebar, catalogMore);
      expect(retry.textContent).toContain("Retry");
      expect(sidebar.querySelector('.sidebar-session-empty-hint[role="status"]')?.textContent).toBe(
        "Codex: Incomplete catalog",
      );
      reply(async () => matchingCatalog());
      retry.click();
      await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
      expect(sidebar.querySelector(catalogMore)).toBeNull();
      expect(sidebar.textContent).not.toContain("Incomplete catalog");
    },
  );

  it.each(["grouped", "running"])(
    "rechecks partial shared rows without a cursor in the %s sidebar",
    async (view) => {
      const { sidebar, enableCatalog, reply, request } = await emptyCatalogFixture();
      const first = matchingCatalog();
      const catalog = first.catalogs[0]!;
      catalog.requiresFreshList = true;
      const host = catalog.hosts[0]!;
      host.sessions[0]!.status = "active";
      host.error = { code: "FILTER_PARTIAL", message: "Only some matches are available" };
      reply(async () => first);
      enableCatalog();
      await vi.waitFor(() => expect(sidebar.textContent).toContain("Catalog conversation"));
      if (view === "running") {
        sidebar.toggleRunningSessions();
        await expectHint(sidebar);
      }
      const retry = await pageButton(sidebar, catalogMore);
      expect(retry.textContent).toContain("Retry");
      const pending = createDeferred<SessionsCatalogListResult>();
      request.mockClear();
      reply(() => pending.promise);
      retry.click();
      await vi.waitFor(() => expect(sidebar.textContent).not.toContain("Catalog conversation"));
      const reads = request.mock.calls.filter(([method]) => method === "sessions.catalog.list");
      expect(reads).toHaveLength(1);
      expect(reads[0]![1]).not.toHaveProperty("cursors");
      const current = matchingCatalog();
      current.catalogs[0]!.requiresFreshList = true;
      Object.assign(current.catalogs[0]!.hosts[0]!.sessions[0]!, {
        name: "Rechecked conversation",
        status: "active",
      });
      pending.resolve(current);
      await vi.waitFor(() => expect(sidebar.textContent).toContain("Rechecked conversation"));
      expect(sidebar.querySelector(catalogMore)).toBeNull();
      expect(sidebar.textContent).not.toContain("Only some matches are available");
    },
  );

  it("retries an initial discovery failure without a catalog to page", async () => {
    const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
    reply(async () => {
      throw new Error("Cannot reach source: token=fixture-only");
    });
    enableCatalog();
    await vi.waitFor(() =>
      expect(sidebar.sessionData.sessionCatalogRefreshStatus.error).toBeTruthy(),
    );
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    const retry = await pageButton(sidebar, ".sidebar-session-catalog-load-more");
    expect(retry.textContent).toContain("Retry");
    const reason = retry.previousElementSibling;
    expect(reason?.getAttribute("role")).toBe("status");
    expect(reason?.textContent).toContain("Cannot reach source");
    expect(sidebar.textContent).not.toContain("fixture-only");
    expect(sidebar.textContent?.match(/Cannot reach source/g)).toHaveLength(1);
    const pending = createDeferred<SessionsCatalogListResult>();
    reply(() => pending.promise);
    retry.click();
    await expectHint(sidebar);
    expect(retry.disabled).toBe(true);
    pending.resolve(matchingCatalog());
    await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
    expect(sidebar.querySelector(".sidebar-session-catalog-load-more")).toBeNull();
    expect(sidebar.textContent).not.toContain("Cannot reach source");
  });

  it("shows a pending native child read beside an idle catalog pager", async () => {
    const key = "agent:main:project";
    const parent: GatewaySessionRow = {
      key,
      kind: "direct",
      agentId: "main",
      label: "Review notes",
      hasActiveSubagentRun: true,
    };
    const { sidebar, sessions, gatewayHarness, request } = await mountRoster(undefined, [parent]);
    const catalog = matchingCatalog();
    catalog.catalogs[0]!.hosts[0]!.nextCursor = "older";
    const requestImpl = request.getMockImplementation()!;
    request.mockImplementation((method, ...args) =>
      method === "sessions.catalog.list" ? Promise.resolve(catalog) : requestImpl(method, ...args),
    );
    gatewayHarness.publish({
      hello: {
        ...gatewayHarness.gateway.snapshot.hello!,
        features: { methods: ["sessions.catalog.list"] },
      },
    });
    await pageButton(sidebar, catalogMore);
    const child = createDeferred<SessionsListResult>();
    const list = sessions.list.getMockImplementation()!;
    sessions.list.mockImplementation((options) =>
      options?.spawnedBy === key ? child.promise : list(options),
    );
    try {
      sidebar.toggleRunningSessions();
      await vi.waitFor(() =>
        expect(sidebar.sessionData.loadingChildSessionKeys.has(key)).toBe(true),
      );
      await expectHint(sidebar);
      expect(sessionKeys(sidebar)).toEqual([]);
      expect((await pageButton(sidebar, catalogMore)).disabled).toBe(false);
      expect(
        sidebar.querySelector('.sidebar-session-empty-hint[role="status"]')?.textContent,
      ).toContain("Loading");
    } finally {
      child.resolve({ ...sessions.result, sessions: [], count: 0 });
    }
    await vi.waitFor(() => expect(sidebar.sessionData.loadedChildSessionKeys.has(key)).toBe(true));
    await expectHint(sidebar);
    expect(sidebar.querySelector(".sidebar-session-empty-hint")).toBeNull();
    expect((await pageButton(sidebar, catalogMore)).disabled).toBe(false);
  });

  it("does not offer or wait for pages in a hidden source", async () => {
    const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
    const first = matchingCatalog();
    first.catalogs[0]!.hosts[0]!.nextCursor = "unread-page";
    reply(async () => first);
    enableCatalog();
    await pageButton(sidebar, catalogMore);
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    sidebar.hiddenSessionCatalogIds = new Set(["codex"]);
    sidebar.invalidate();
    await expectHint(sidebar, true);
    expect(sidebar.querySelector(catalogMore)).toBeNull();
    sidebar.hiddenSessionCatalogIds = new Set();
    sidebar.invalidate();
    await expectHint(sidebar);
    await pageButton(sidebar, catalogMore);
    await selectFilter(sidebar, "status:archived");
    await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
    expect(sidebar.querySelector(catalogMore)).toBeNull();
  });

  it("keeps the scoped running CLI chat and its navigation when the catalog is collapsed", async () => {
    const { sidebar, enableCatalog, reply } = await emptyCatalogFixture();
    const page = matchingCatalog();
    const entries = page.catalogs[0]!.hosts[0]!.sessions;
    const chat = entries[0]!;
    entries.push(
      { ...chat, threadId: "idle", name: "Idle chat" },
      {
        ...chat,
        threadId: "other",
        name: "Other owner",
        status: "running",
        createdActor: undefined,
      },
    );
    chat.status = "running";
    reply(async () => page);
    enableCatalog();
    const link = () => sidebar.querySelector<HTMLAnchorElement>("[data-catalog-session-key] a");
    await vi.waitFor(() => expect(link()?.textContent).toContain("Catalog conversation"));
    const href = link()!.href;
    sidebar
      .querySelector<HTMLButtonElement>(
        '[data-session-section="catalog:codex"] .sidebar-session-group-toggle',
      )!
      .click();
    await settleLitElement(sidebar);
    expect(link()).toBeNull();
    sidebar.toggleRunningSessions();
    await expectHint(sidebar);
    expect(link()?.href).toBe(href);
    expect(sidebar.querySelectorAll("[data-catalog-session-key]")).toHaveLength(1);
    expect(sidebar.textContent).not.toContain("Idle chat");
    expect(sidebar.textContent).not.toContain("Other owner");
    reply(async () => matchingCatalog());
    await sidebar.sessionData.refreshSessionCatalogs();
    await expectHint(sidebar, true);
    expect(link()).toBeNull();
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    expect(link()).toBeNull();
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

  it("finds another agent's running Home and keeps roster retry and empty feedback", async () => {
    const home = rosterSession("working", Date.now(), { hasActiveRun: true, status: "running" });
    const { sidebar, context, sessions, result } = await mountRoster(undefined, [home]);
    await useSidebarMode(sidebar, context, "roster");
    sidebar.toggleRunningSessions();
    await vi.waitFor(() => expect(sessionKeys(sidebar)).toEqual([home.key]));
    sessions.list.mockRejectedValueOnce(new Error("Fixture list failed"));
    await rosterActivityStore(context).refresh();
    const retry = await pageButton(sidebar, ".sidebar-agent-roster__link");
    await expectHint(sidebar);
    result.sessions = [];
    result.count = 0;
    sidebar.sessionData.sessionsResult = null;
    retry.click();
    await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
    expect(sidebar.querySelector(".sidebar-agent-roster__link")).toBeNull();
    expect(sessionKeys(sidebar)).toEqual([]);
  });

  it.each(["status:archived", "owner:profile-sam", "involving-me"])(
    "keeps a routed running Home out of single-agent results excluded by %s",
    async (filter) => {
      const home = rosterSession("main", Date.now(), {
        hasActiveRun: true,
        status: "running",
        owner: { actor: owners[0] },
      });
      const { sidebar, context, sessions, result } = await mountRoster(undefined, [home]);
      await useSidebarMode(sidebar, context, "chip");
      sidebar.sessionKey = home.key;
      sidebar.toggleRunningSessions();
      await vi.waitFor(() => expect(sessionKeys(sidebar)).toEqual([home.key]));
      const empty = { ...result, count: 0, sessions: [] };
      sessions.list.mockResolvedValue(empty);
      await selectFilter(sidebar, filter);
      sessions.publishList({ result: empty });
      sidebar.sessionData.activeSessionLineageRoot = home;
      sidebar.invalidate();
      await vi.waitFor(() => expect(sidebar.sessionData.sessionsResult?.sessions).toEqual([]));
      await vi.waitFor(() => expect(sidebar.textContent).toContain(hint));
      expect(sidebar.mainSessionRow()?.key).toBe(home.key);
      expect(sessionKeys(sidebar)).toEqual([]);
      const ring = () => sidebar.querySelector(".sidebar-footer-bar__home .session-glyph__ring");
      sidebar.toggleRunningSessions();
      await vi.waitFor(() => expect(ring()).not.toBeNull());
      sidebar.toggleRunningSessions();
      await expectHint(sidebar, true);
      expect(sessionKeys(sidebar)).toEqual([]);
      expect(ring()).not.toBeNull();
    },
  );

  it("only adds a running saved pin to statuses that include active sessions", async () => {
    const key = "agent:main:release";
    const pin = {
      key,
      sessionId: "release",
      kind: "direct",
      agentId: "main",
      label: "Release checklist",
      hasActiveRun: true,
      status: "running",
    } as const;
    const { sidebar, context } = await mountRoster(undefined, [pin], undefined, [pin]);
    await useSidebarMode(sidebar, context, "roster");
    sidebar.sidebarEntries = [`session:${key}`];
    sidebar.toggleRunningSessions();
    await vi.waitFor(() => expect(sessionKeys(sidebar)).toEqual([key]));
    for (const status of ["archived", "snoozed", "all"] as const) {
      await selectFilter(sidebar, `status:${status}`);
      await vi.waitFor(() => expect(sessionKeys(sidebar)).toEqual(status === "all" ? [key] : []));
    }
  });

  it.each(["chip", "roster"] as const)(
    "shows a pending child read and retries it in the running %s list",
    async (mode) => {
      const key = "agent:main:project";
      const child = {
        key: "agent:main:subagent:review",
        kind: "direct",
        spawnedBy: key,
        hasActiveRun: true,
        status: "running",
      } as const;
      const parent = {
        key,
        kind: "direct",
        agentId: "main",
        label: "Review notes",
        hasActiveSubagentRun: true,
      } as const;
      const { sidebar, sessions, context } = await mountRoster(
        undefined,
        [parent],
        undefined,
        [],
        [],
        [child],
      );
      await useSidebarMode(sidebar, context, mode);
      if (mode === "chip") {
        sessions.publishList({
          result: { ...sessions.result, hasMore: true, nextOffset: 1 },
        });
      }
      const read = createDeferred<never>();
      const list = sessions.list.getMockImplementation()!;
      sessions.list.mockImplementation((options) =>
        options?.spawnedBy === key ? read.promise : list(options),
      );
      sidebar.toggleRunningSessions();
      await vi.waitFor(() =>
        expect(sidebar.sessionData.loadingChildSessionKeys.has(key)).toBe(true),
      );
      await expectHint(sidebar);
      expect(
        sidebar.querySelector('.sidebar-session-empty-hint[role="status"]')?.textContent,
      ).toContain("Loading");
      sessions.list.mockImplementation(list);
      read.reject(new Error("Cannot load child sessions"));
      const retry = await pageButton(sidebar, `[data-retry-child-sessions="${key}"]`);
      expect(retry.getAttribute("aria-label")).toContain("Review notes");
      await expectHint(sidebar);
      retry.click();
      await vi.waitFor(() => expect(sessionKeys(sidebar)).toEqual([key]));
      expect(sidebar.querySelector("[data-retry-child-sessions]")).toBeNull();
    },
  );

  it("does not fetch an unopened branch just to show a working parent", async () => {
    const key = "agent:main:project";
    const { sidebar, sessions } = await mountRoster(undefined, [
      {
        key,
        kind: "direct",
        agentId: "main",
        label: "Review notes",
        hasActiveRun: true,
        status: "running",
        childSessions: ["agent:main:dashboard:notes"],
      },
    ]);
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    expect(sessionKeys(sidebar)).toEqual([key]);
    expect(sessions.list).not.toHaveBeenCalledWith(expect.objectContaining({ spawnedBy: key }));
    expect(sidebar.querySelector("[data-retry-child-sessions]")).toBeNull();
    expect(sidebar.textContent).not.toContain("Loading");
  });

  it("keeps the failed read of an idle nested chat with its visible running ancestor", async () => {
    const key = "agent:main:project";
    const follow = "agent:main:dashboard:notes";
    const leaf: GatewaySessionRow = {
      key: "agent:main:dashboard:checks",
      kind: "direct",
      agentId: "main",
      label: "Checks",
      spawnedBy: follow,
    };
    const child: GatewaySessionRow = {
      key: follow,
      kind: "direct",
      agentId: "main",
      label: "Follow up",
      spawnedBy: key,
      childSessions: [leaf.key],
    };
    const parent: GatewaySessionRow = {
      key,
      kind: "direct",
      agentId: "main",
      label: "Review notes",
      childSessions: [follow],
      hasActiveRun: true,
      status: "running",
    };
    const { sidebar, sessions } = await mountRoster(undefined, [parent, child, leaf]);
    const list = sessions.list.getMockImplementation()!;
    const reads: string[] = [];
    let failed = true;
    sessions.list.mockImplementation(async (options) => {
      const target = options?.spawnedBy;
      if (!target) {
        return list(options);
      }
      reads.push(target);
      if (target === follow && failed) {
        throw new Error("Cannot load checks");
      }
      return { ...sessions.result, sessions: [target === key ? child : leaf], count: 1 };
    });
    const disclosure = (target: string) => `[data-child-session-toggle="${target}"]`;
    for (const target of [key, follow]) {
      (await pageButton(sidebar, disclosure(target))).click();
    }
    const retry = "[data-retry-child-sessions]";
    expect((await pageButton(sidebar, retry)).getAttribute("aria-label")).toBe("Retry: Follow up");
    reads.length = 0;
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    expect(sessionKeys(sidebar)).toEqual([key]);
    const actions = sidebar.querySelectorAll<HTMLButtonElement>(retry);
    expect([...actions].map((button) => button.getAttribute("aria-label"))).toEqual([
      "Retry: Review notes",
    ]);
    expect(sidebar.textContent).toContain("Cannot load checks");
    expect(reads).toEqual([]);
    failed = false;
    actions[0]!.click();
    await vi.waitFor(() => expect(sidebar.querySelector(retry)).toBeNull());
    expect(reads).toEqual([follow]);
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    for (const target of [key, follow]) {
      expect(sidebar.querySelector(disclosure(target))?.getAttribute("aria-expanded")).toBe("true");
    }
    expect(sessionKeys(sidebar)).toEqual([key, follow, leaf.key]);
    expect(reads).toEqual([follow]);
  });

  it.each(["subagent", "parent", "both"] as const)(
    "retries only the failed read of an expanded chat while running: %s",
    async (source) => {
      const key = "agent:main:project";
      const worker = "agent:main:subagent:review";
      const child: GatewaySessionRow = {
        key: "agent:main:dashboard:notes",
        kind: "direct",
        agentId: "main",
        spawnedBy: key,
      };
      const parent: GatewaySessionRow = {
        key,
        kind: "direct",
        agentId: "main",
        label: "Review notes",
        childSessions: [worker, child.key],
        hasActiveSubagentRun: source !== "parent",
        ...(source !== "subagent" ? { hasActiveRun: true, status: "running" } : {}),
      };
      const middle: GatewaySessionRow = {
        ...child,
        key: worker,
        childSessions: ["agent:main:subagent:build"],
        ...(source !== "parent" ? { hasActiveRun: true, status: "running" } : {}),
      };
      const { sidebar, sessions } = await mountRoster(undefined, [parent, middle, child]);
      const list = sessions.list.getMockImplementation()!;
      const reads: string[] = [];
      let failed = true;
      sessions.list.mockImplementation(async (options) => {
        const target = options?.spawnedBy;
        if (!target) {
          return list(options);
        }
        reads.push(target);
        if (target === worker && failed) {
          throw new Error("Worker unavailable");
        }
        const rows = target === key ? [middle, child] : [];
        return { ...sessions.result, sessions: rows, count: rows.length };
      });
      const disclosure = `[data-child-session-toggle="${key}"]`;
      (await pageButton(sidebar, disclosure)).click();
      const retry = "[data-retry-child-sessions]";
      await pageButton(sidebar, retry);
      expect(sessionKeys(sidebar)).toContain(child.key);
      reads.length = 0;
      sidebar.toggleRunningSessions();
      await settleLitElement(sidebar);
      expect(sessionKeys(sidebar)).toEqual([key]);
      expect(sidebar.querySelector(disclosure)).toBeNull();
      const actions = sidebar.querySelectorAll<HTMLButtonElement>(retry);
      expect([...actions].map((button) => button.getAttribute("aria-label"))).toEqual([
        "Retry: Review notes",
      ]);
      expect(sidebar.textContent).toContain("Worker unavailable");
      expect(reads).toEqual([]);
      failed = false;
      actions[0]!.click();
      await vi.waitFor(() => expect(sidebar.querySelector(retry)).toBeNull());
      expect(reads).toEqual([worker]);
      sidebar.toggleRunningSessions();
      await settleLitElement(sidebar);
      expect(sidebar.querySelector(disclosure)?.getAttribute("aria-expanded")).toBe("true");
      expect(sessionKeys(sidebar)).toContain(child.key);
      expect(sidebar.querySelector(retry)).toBeNull();
    },
  );

  it("offers one retry for failed reads under the same visible chat", async () => {
    const key = "agent:main:project";
    const worker = "agent:main:subagent:review";
    const nested = "agent:main:subagent:build";
    const parent: GatewaySessionRow = {
      key,
      kind: "direct",
      agentId: "main",
      label: "Review notes",
      childSessions: [worker],
      hasActiveSubagentRun: true,
    };
    const middle: GatewaySessionRow = {
      key: worker,
      kind: "direct",
      agentId: "main",
      spawnedBy: key,
      childSessions: [nested],
    };
    const { sidebar, sessions } = await mountRoster(undefined, [parent, middle]);
    const list = sessions.list.getMockImplementation()!;
    const reads: string[] = [];
    const failing = new Set([key, worker]);
    sessions.list.mockImplementation(async (options) => {
      const target = options?.spawnedBy;
      if (!target) {
        return list(options);
      }
      reads.push(target);
      if (failing.has(target)) {
        throw new Error(target === key ? "Chat unavailable" : "Worker unavailable");
      }
      const child: GatewaySessionRow = {
        key: nested,
        kind: "direct",
        agentId: "main",
        spawnedBy: worker,
        hasActiveRun: true,
        status: "running",
      };
      return { ...sessions.result, sessions: [target === key ? middle : child], count: 1 };
    });
    sidebar.toggleRunningSessions();
    await vi.waitFor(() => expect(sidebar.sessionData.childSessionErrorsByParent.size).toBe(2));
    await settleLitElement(sidebar);
    expect(reads.toSorted()).toEqual([key, worker].toSorted());
    const retries = () =>
      sidebar.querySelectorAll<HTMLButtonElement>("[data-retry-child-sessions]");
    expect([...retries()].map((button) => button.getAttribute("aria-label"))).toEqual([
      "Retry: Review notes",
    ]);
    expect(sidebar.textContent).toContain("Chat unavailable");
    expect(sidebar.textContent).toContain("Worker unavailable");
    failing.delete(key);
    retries()[0]!.click();
    await vi.waitFor(() =>
      expect([...sidebar.sessionData.childSessionErrorsByParent.keys()]).toEqual([worker]),
    );
    await settleLitElement(sidebar);
    expect(reads.slice(2).toSorted()).toEqual([key, worker].toSorted());
    expect(retries()).toHaveLength(1);
    expect(retries()[0]?.getAttribute("aria-label")).toBe("Retry: Review notes");
    expect(sidebar.textContent).not.toContain("Chat unavailable");
    expect(sidebar.textContent).toContain("Worker unavailable");
    failing.clear();
    retries()[0]!.click();
    await vi.waitFor(() => expect(sessionKeys(sidebar)).toEqual([key]));
    expect(reads.slice(4)).toEqual([worker]);
    expect(retries()).toHaveLength(0);
  });

  it.each([
    { parent: "idle", status: "queued", mode: "chip" },
    { parent: "idle", status: "running", mode: "chip" },
    { parent: "queued", status: "queued", mode: "chip" },
    { parent: "queued", status: "running", mode: "chip" },
    { parent: "idle", status: "queued", mode: "roster" },
    { parent: "idle", status: "missing", mode: "roster" },
    { parent: "idle", status: "missing", mode: "chip" },
  ] as const)(
    "settles the $mode list after checking a $status subagent (parent: $parent)",
    async ({ parent, status, mode }) => {
      const key = "agent:main:project";
      const childKey = "agent:main:subagent:review";
      const { sidebar, sessions, context } = await mountRoster(
        undefined,
        [
          {
            key,
            kind: "direct",
            agentId: "main",
            childSessions: [childKey],
            hasActiveSubagentRun: true,
            ...(parent === "queued" ? { status: parent, hasActiveRun: true } : {}),
          },
        ],
        undefined,
        [],
        [],
        status === "missing"
          ? []
          : [{ key: childKey, kind: "direct", spawnedBy: key, hasActiveRun: true, status }],
      );
      await useSidebarMode(sidebar, context, mode);
      sidebar.toggleRunningSessions();
      await vi.waitFor(() =>
        expect(sessions.list).toHaveBeenCalledWith(expect.objectContaining({ spawnedBy: key })),
      );
      await vi.waitFor(() =>
        expect(sidebar.sessionData.loadedChildSessionKeys.has(key)).toBe(true),
      );
      await settleLitElement(sidebar);
      expect(sessionKeys(sidebar)).toEqual(status === "running" ? [key] : []);
      await expectHint(sidebar, status !== "running");
      expect(sidebar.textContent).not.toContain("Loading");
    },
  );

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

  const busy = new GatewayRequestError({
    code: "UNAVAILABLE",
    message: "Busy",
    retryable: true,
    retryAfterMs: 7_000,
  });
  const parent = "agent:main:project";
  const worker = { key: "agent:main:subagent:review", kind: "direct", spawnedBy: parent } as const;
  const child = {
    key: "agent:main:dashboard:notes",
    kind: "direct",
    spawnedBy: worker.key,
  } as const;
  const page = (rows: GatewaySessionRow[], nextOffset: number | null = null) => ({
    ...sessionsResult(rows),
    hasMore: nextOffset !== null,
    nextOffset,
  });

  async function mountPagedSidebar() {
    const harness = createSessionsHarness("main", [parent]);
    const first = page(harness.result.sessions, 1);
    harness.publishList({ result: first });
    const describeWorker = vi.fn(async (key: string): Promise<{ session: GatewaySessionRow }> => ({
      session: { ...worker, key },
    }));
    const connection = createGatewayHarness(
      createTestGatewayClient((method, params) =>
        method === "sessions.describe" ? describeWorker(String(asOptionalRecord(params)?.key)) : {},
      ),
    );
    const hello = connection.gateway.snapshot.hello!;
    connection.publish({
      hello: {
        ...hello,
        features: { ...hello.features, capabilities: [SESSION_LIST_EXCLUDE_SUBAGENT_KEYS] },
      },
    });
    const { sidebar } = await mountSidebar(connection.gateway, harness.sessions);
    await pageButton(sidebar);
    return {
      sidebar,
      first,
      harness,
      connection,
      describeWorker,
      list: harness.list.mockClear(),
      visible: () => sidebar.visibleSessionRowsInOrder().map((row) => row.key),
      children: () => sidebar.findSidebarMenuSessionByKey(parent)?.children.map((row) => row.key),
    };
  }

  it.each(["grouping changes", "the sidebar closes"])(
    "drops a click if %s while the pager loads",
    async (change) => {
      const { sidebar, list } = await mountPagedSidebar();
      const peek = vi.spyOn(loadSidebarPagination, "peek").mockReturnValueOnce(undefined);
      try {
        const click = sidebar.loadMoreSidebarSessions();
        if (change === "grouping changes") {
          setSessionsGrouping(sidebar.sessionOrganizer, "none");
        } else {
          sidebar.remove();
        }
        await click;
        expect(list).not.toHaveBeenCalled();
      } finally {
        peek.mockRestore();
      }
    },
  );

  it.each(["category", "none"] as const)(
    "loads one native page per Running sessions action with %s grouping",
    async (grouping) => {
      const { sidebar, list, visible } = await mountPagedSidebar();
      setSessionsGrouping(sidebar.sessionOrganizer, grouping);
      sidebar.toggleRunningSessions();
      const idle = { key: "agent:main:idle", kind: "direct" as const };
      const running = { ...idle, key: "agent:main:build", hasActiveRun: true };
      list
        .mockResolvedValueOnce(page([idle], 2))
        .mockResolvedValueOnce(page([{ ...idle, key: "agent:main:notes" }], 3))
        .mockResolvedValue(page([running]));
      for (const count of [1, 2]) {
        expect((await pageButton(sidebar)).disabled).toBe(false);
        await sidebar.loadMoreSidebarSessions();
        await expectHint(sidebar);
        expect(list).toHaveBeenCalledTimes(count);
        expect(visible()).toEqual([]);
      }
      (await pageButton(sidebar)).click();
      await vi.waitFor(() => expect(visible()).toEqual([running.key]));
      expect(list.mock.calls.map(([params]) => params?.offset)).toEqual([1, 2, 3]);
      expect(sidebar.querySelector(pagination)).toBeNull();
      sidebar.toggleRunningSessions();
      await settleLitElement(sidebar);
      expect(visible()).toContain(idle.key);
    },
  );

  it("stops an ordinary scan if Running sessions is enabled during the request", async () => {
    const { sidebar, list } = await mountPagedSidebar();
    const pending = createDeferred<ReturnType<typeof page>>();
    list.mockReturnValueOnce(pending.promise).mockResolvedValue(page([]));
    const loading = sidebar.loadMoreSidebarSessions();
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    sidebar.toggleRunningSessions();
    pending.resolve(page([{ key: "agent:main:idle", kind: "direct" }], 2));
    await loading;
    expect(list).toHaveBeenCalledOnce();
    expect((await pageButton(sidebar)).disabled).toBe(false);
  });

  it("finishes visible parents in the background after the last page and preserves Undo", async () => {
    const { sidebar, first, list, harness, children, describeWorker } = await mountPagedSidebar();
    const rows = Array.from({ length: 199 }, (_, i) => ({
      ...child,
      key: child.key + i,
      spawnedBy: worker.key + i,
    }));
    const initial = page([...first.sessions, ...rows], 200);
    harness.publishList({ result: initial });
    const direct = { key: "agent:main:direct", kind: "direct" as const };
    const paged = { ...child, spawnedBy: rows[0]!.spawnedBy };
    const older = { ...child, key: "agent:main:older" };
    list.mockResolvedValueOnce(page([direct, paged], 202)).mockResolvedValue(page([older]));
    vi.useFakeTimers();
    await sidebar.loadMoreSidebarSessions();
    await vi.advanceTimersByTimeAsync(0);
    expect(sidebar.findSidebarMenuSessionByKey(direct.key)).toBeDefined();
    describeWorker.mockResolvedValueOnce({ session: { ...worker, archived: true } });
    describeWorker.mockRejectedValueOnce(busy);
    await sidebar.loadMoreSidebarSessions();
    await vi.advanceTimersByTimeAsync(6999);
    expect(sidebar.findSidebarMenuSessionByKey(older.key)).toBeDefined();
    expect(sidebar.sessionData.sessionsResult?.hasMore).toBe(false);
    expect(describeWorker.mock.calls).toEqual([
      [paged.spawnedBy],
      [older.spawnedBy],
      [rows[1]!.spawnedBy],
    ]);
    expect(children()).toContain(paged.key);
    const undo = harness.sessions.beginArchive(paged.key, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(children()).not.toContain(paged.key);
    undo!();
    await vi.advanceTimersByTimeAsync(1);
    expect(children()).toContain(paged.key);
    expect(describeWorker).toHaveBeenCalledTimes(rows.length + 2);
    expect(children()).toContain(rows.at(-1)!.key);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("continues past a collapsed project and category without renewing the worker allowance", async () => {
    const { sidebar, list, visible, children, describeWorker } = await mountPagedSidebar();
    const pending = createDeferred<{ session: GatewaySessionRow }>();
    describeWorker.mockReturnValueOnce(pending.promise);
    const older = { key: "agent:main:older", kind: "direct" as const };
    const hidden = Array.from({ length: SIDEBAR_SESSION_PAGE_SIZE }, (_, i) => ({
      ...child,
      key: child.key + i,
      spawnedBy: worker.key + i,
    }));
    sidebar.sessionOrganizer.toggleSection("category:Work");
    list
      .mockResolvedValueOnce(page([child], 2))
      .mockResolvedValueOnce(page(hidden, hidden.length + 2))
      .mockResolvedValueOnce(
        page([{ ...older, key: "agent:main:work", category: "Work" }], hidden.length + 3),
      )
      .mockResolvedValue(page([older]));
    const loading = sidebar.loadMoreSidebarSessions();
    try {
      await vi.waitFor(() => expect(describeWorker).toHaveBeenCalledOnce());
      expect(list).toHaveBeenCalledOnce();
    } finally {
      pending.resolve({ session: { ...worker, spawnedBy: worker.key + "-outer" } });
    }
    await loading;
    await vi.waitFor(() => expect(children()).toContain(child.key));
    expect(visible()).toContain(older.key);
    expect(describeWorker).toHaveBeenCalledTimes(SIDEBAR_SESSION_PAGE_SIZE);
    expect(list.mock.lastCall?.[0]?.offset).toBe(hidden.length + 3);
  });

  it("shows the next direct chat past a collapsed group before an unrelated worker settles", async () => {
    const { sidebar, harness, list, visible, describeWorker } = await mountPagedSidebar();
    setSessionsGrouping(sidebar.sessionOrganizer, "project");
    sidebar.setSessionsNestProjectGroups(true);
    const path = "/workspace/Garden";
    sidebar.toggleSection(projectSessionGroupId(path, "Review"));
    const rows = Array.from({ length: 31 }, (_, i) => ({
      key: "agent:main:garden-" + i,
      kind: "direct" as const,
      spawnedWorkspaceDir: path,
      category: i >= 14 && i < 30 ? "Review" : undefined,
      updatedAt: 100 - i,
    }));
    harness.publishList({ result: page(rows.slice(0, 15), 200) });
    expect(visible()).toHaveLength(14);
    const pending = createDeferred<{ session: GatewaySessionRow }>();
    describeWorker.mockReturnValueOnce(pending.promise);
    list.mockResolvedValueOnce(page([...rows, child], 32)).mockResolvedValue(page([]));
    const loading = sidebar.loadMoreSidebarSessions();
    try {
      await vi.waitFor(() => expect(visible()).toContain(rows[30]!.key));
      expect(visible()).toHaveLength(15);
    } finally {
      pending.resolve({ session: worker });
      await loading;
    }
    expect(list).toHaveBeenCalledOnce();
  });

  it("keeps an older chat visible through pages of scheduled jobs", async () => {
    const { sidebar, list, visible, first } = await mountPagedSidebar();
    const older = { key: "agent:main:older", kind: "direct" as const, createdVia: "cron" as const };
    const job = { key: "agent:main:cron:weekly", kind: "direct" as const };
    const pending = createDeferred<ReturnType<typeof page>>();
    list
      .mockResolvedValueOnce(page([older]))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(page([older]));
    await sidebar.loadMoreSidebarSessions();
    expect(visible()).toContain(older.key);
    setSessionsShowCron(sidebar.sessionOrganizer, true);
    try {
      await vi.waitFor(() => expect(list.mock.lastCall?.[0]?.excludeCronKeys).toBe(false));
      expect(visible()).toContain(older.key);
    } finally {
      pending.resolve(page([job, ...first.sessions], 2));
    }
    await vi.waitFor(() => expect(visible()).toContain(job.key));
    expect(visible()).toContain(older.key);
    setSessionsShowCron(sidebar.sessionOrganizer, false);
    await vi.waitFor(() => expect(visible()).not.toContain(job.key));
    expect(visible()).toContain(older.key);
  });

  it("does not spend the disclosure on hidden children", async () => {
    const { sidebar, list, describeWorker } = await mountPagedSidebar();
    const later = { ...child, key: child.key + "-later", spawnedBy: worker.key + "-later" };
    const system = { ...child, key: child.key + "-system", spawnedBy: worker.key + "-system" };
    setSessionsGrouping(sidebar.sessionOrganizer, "none");
    setSessionsShowSystem(sidebar.sessionOrganizer, false);
    vi.useFakeTimers();
    list.mockResolvedValue(
      page([
        { ...later, snoozedUntil: Date.now() + 6000 },
        { ...system, createdActor: { type: "system", id: "test-system" } },
        child,
      ]),
    );
    await sidebar.loadMoreSidebarSessions();
    await vi.advanceTimersByTimeAsync(0);
    expect(describeWorker.mock.calls).toEqual([[worker.key]]);
    setSessionsShowSystem(sidebar.sessionOrganizer, true);
    await vi.advanceTimersByTimeAsync(6001);
    expect(describeWorker).toHaveBeenCalledWith(system.spawnedBy);
    expect(describeWorker).toHaveBeenCalledWith(later.spawnedBy);
  });

  it("keeps nesting when a worker leaves the first page and releases the child on archive", async () => {
    const { sidebar, first, harness, list, children, visible, describeWorker, connection } =
      await mountPagedSidebar();
    harness.publishList({ result: page([...first.sessions, worker], 2) });
    list.mockResolvedValue(page([child]));
    await sidebar.loadMoreSidebarSessions();
    expect(children()).toContain(child.key);
    const pending = createDeferred<{ session: typeof worker }>();
    describeWorker.mockReturnValueOnce(pending.promise);
    harness.publishList({ result: first });
    try {
      await vi.waitFor(() => expect(describeWorker).toHaveBeenCalledOnce());
      expect(children()).toContain(child.key);
    } finally {
      pending.resolve({ session: worker });
    }
    await settleLitElement(sidebar);
    describeWorker.mockResolvedValue({ session: { ...worker, archived: true } });
    connection.publishEvent("sessions.changed", { reason: "update", agentId: "main" });
    await sidebar.sessionData.refreshSidebarSessions();
    await vi.waitFor(() => expect(visible()).toContain(child.key));
    expect(children()).not.toContain(child.key);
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
      const existing = { ...child, key: "agent:main:existing", updatedAt: 99 };
      rows[1] = existing;
      harness.publishList({ result: page(rows, count) });
      list.mockResolvedValue(page([...rows, { ...child, updatedAt: 1 }]));
      describeWorker.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
      expect(visible()).toHaveLength(count);
      vi.useFakeTimers();
      await sidebar.loadMoreSidebarSessions();
      await vi.advanceTimersByTimeAsync(6999);
      expect(visible()).toContain(existing.key);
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
