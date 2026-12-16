import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { patchSettings } from "../app/settings.ts";
import { childSessionListQuery } from "../lib/sessions/child-session-data.ts";
import {
  mountRoster,
  owners,
  selectFilter,
  settleRoster,
} from "../test-helpers/app-sidebar-cases/roster.test-support.ts";
import { setupSidebarTest } from "../test-helpers/app-sidebar-setup.ts";
import { catalogPage } from "../test-helpers/app-sidebar.ts";
import "../test-helpers/load-styles.ts";
import {
  projectSidebarSessionReference,
  type SidebarReferenceMemo,
} from "./app-sidebar-agent-session-rows.ts";
import { getAppSidebarOwner } from "./app-sidebar.tsx";
import { SidebarProjectionMemo } from "./sidebar-projection-cache.ts";

setupSidebarTest();

it("only shows a child disclosure on pins that can expand a sidebar branch", async () => {
  const main = "agent:main:main";
  const homeChild = "agent:main:home-child";
  const parent = "agent:main:project";
  const projectChild = "agent:main:project-child";
  const { sidebar } = await mountRoster(undefined, [
    {
      key: main,
      agentId: "main",
      kind: "direct",
      label: "Main session",
      childSessions: [homeChild],
    },
    {
      key: homeChild,
      agentId: "main",
      kind: "direct",
      label: "Release notes",
      spawnedBy: main,
    },
    {
      key: parent,
      agentId: "main",
      kind: "direct",
      label: "Design review",
      childSessions: [projectChild],
    },
    {
      key: projectChild,
      agentId: "main",
      kind: "direct",
      label: "Review screenshots",
      spawnedBy: parent,
    },
  ]);
  patchSettings({ sidebarAgentsMode: "chip" });
  sidebar.sidebarEntries = [main, parent].map((key) => `session:${key}`);
  await settleRoster(sidebar);

  const pins = sidebar.querySelector(".sidebar-recent-sessions--pinned")!;
  const disclosure = (key: string) =>
    pins.querySelector<HTMLButtonElement>(`[data-child-session-toggle="${key}"]`);
  expect(pins.querySelector(`[data-session-key="${main}"] a`)?.textContent).toContain(
    "Main session",
  );
  expect(sidebar.querySelector(`[data-session-key="${homeChild}"]`)?.textContent).toContain(
    "Release notes",
  );
  expect(disclosure(main)).toBeNull();

  const toggle = disclosure(parent)!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  toggle.click();
  await settleRoster(sidebar);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(pins.querySelector(`[data-session-key="${projectChild}"]`)?.textContent).toContain(
    "Review screenshots",
  );
});

for (const mode of ["chip", "roster"] as const) {
  it(`keeps self-parented Home navigable with child discovery in ${mode} mode`, async () => {
    const key = "agent:main:main";
    const { sidebar, context } = await mountRoster(undefined, [
      {
        key,
        agentId: "main",
        kind: "direct",
        parentSessionKey: key,
        updatedAt: 1,
        childSessions: ["agent:main:child", "agent:main:subagent:review"],
        label: "Home",
        lastMessagePreview: "Home context",
      },
      {
        key: "agent:main:child",
        agentId: "main",
        kind: "direct",
        parentSessionKey: key,
        spawnedBy: key,
        updatedAt: 2,
        label: "Child conversation",
      },
      {
        key: "agent:main:subagent:review",
        agentId: "main",
        kind: "direct",
        spawnedBy: key,
        updatedAt: 3,
        hasActiveRun: true,
        label: "Review worker",
      },
    ]);
    patchSettings({ sidebarAgentsMode: mode });
    await settleRoster(sidebar);
    const home = sidebar.projectHomeSession(sidebar.mainSessionRow()!, "main");
    expect(home.key).toBe(key);
    expect(home.subagentSummary?.runningChildCount).toBe(1);
    expect(home.childLoadParentKeys).toContain(key);
    expect(home.children?.map((row) => row.key)).toContain("agent:main:child");
    if (mode === "chip") {
      expect(sidebar.querySelector('[data-session-key="agent:main:child"]')?.textContent).toContain(
        "Child conversation",
      );
    } else {
      const group = '[data-agent-group="main"]';
      expect(sidebar.querySelector(`${group} .sidebar-agent-roster__row`)).not.toBeNull();
      await vi.waitFor(() => {
        expect(
          sidebar.querySelector(`${group} [data-session-key="agent:main:child"]`)?.textContent,
        ).toContain("Child conversation");
      });
      expect(sidebar.querySelectorAll('[data-session-key="agent:main:child"]')).toHaveLength(1);
    }
    sidebar
      .querySelector<HTMLButtonElement>(
        ".sidebar-agent-card__main, .sidebar-workspace-header__main",
      )!
      .click();
    await settleRoster(sidebar);
    sidebar.querySelector<HTMLElement>('.sidebar-agent-menu [data-value="agent:recent"]')!.click();
    await settleRoster(sidebar);
    expect(context.agentSelection.state).toEqual({ selectedId: "recent", scopeId: "recent" });
    expect(sidebar.querySelector(".sidebar-agent-card__main")?.textContent).toContain("Scout");
  });
}

it("keeps agent switching available without a Home session", async () => {
  const { sidebar, context } = await mountRoster(undefined, []);
  expect(sidebar.mainSessionRow()).toBeNull();
  sidebar.querySelector<HTMLButtonElement>(".sidebar-agent-card__main")!.click();
  await settleRoster(sidebar);
  sidebar.querySelector<HTMLElement>('.sidebar-agent-menu [data-value="agent:recent"]')!.click();
  await settleRoster(sidebar);
  expect(context.agentSelection.state).toEqual({ selectedId: "recent", scopeId: "recent" });
  expect(sidebar.querySelector(".sidebar-agent-card__main")?.textContent).toContain("Scout");
});

it("opens a catalog-adopted parent's child from its personal pin", async () => {
  const parent = "agent:main:offlist-parent";
  const child = "agent:main:offlist-child";
  const { sidebar } = await mountRoster(undefined, [
    {
      key: parent,
      agentId: "main",
      kind: "direct",
      updatedAt: 1,
      label: "Off-list parent",
      childSessions: [child],
    },
    {
      key: child,
      agentId: "main",
      kind: "direct",
      updatedAt: 2,
      label: "Off-list child",
      spawnedBy: parent,
    },
  ]);
  patchSettings({ sidebarAgentsMode: "chip" });
  sidebar.sessionData.sessionCatalogs = catalogPage([
    { threadId: "parent", name: "Off-list parent", sessionKey: parent },
  ]).catalogs;
  sidebar.sessionData.requestSessionDataUpdate();
  await settleRoster(sidebar);

  const parentRow = `[data-session-key="${parent}"]`;
  expect(sidebar.querySelectorAll(parentRow)).toHaveLength(1);
  expect(
    sidebar.querySelector(`[data-session-section="catalog:codex"] ${parentRow}`),
  ).not.toBeNull();

  sidebar.sidebarEntries = [`session:${parent}`];
  await settleRoster(sidebar);

  const pins = sidebar.querySelector(".sidebar-recent-sessions--pinned")!;
  const toggle = pins.querySelector<HTMLButtonElement>(`[data-child-session-toggle="${parent}"]`)!;
  expect(toggle).not.toBeNull();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  toggle.click();
  await settleRoster(sidebar);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const childLink = pins.querySelector<HTMLAnchorElement>(`[data-session-key="${child}"] a`)!;
  expect(childLink.textContent).toContain("Off-list child");
  sidebar.onNavigate = vi.fn();
  childLink.click();
  expect(sidebar.onNavigate).toHaveBeenCalledWith("chat", { pathname: "/chat/main/offlist-child" });
});

it.each([false, true])(
  "requires the saved parent to match before filtering its children (matching child: %s)",
  async (matchingChild) => {
    const parent = "agent:main:ada-parent";
    const child = "agent:main:review";
    const hidden = "agent:main:sam-notes";
    const rows = [
      {
        key: parent,
        label: "Ada parent",
        childSessions: [child, hidden],
        owner: { actor: owners[0] },
      },
      {
        key: child,
        label: "Review",
        spawnedBy: parent,
        owner: { actor: owners[matchingChild ? 0 : 1] },
      },
      { key: hidden, label: "Sam notes", spawnedBy: parent, owner: { actor: owners[1] } },
    ];
    const { sidebar } = await mountRoster(
      undefined,
      rows.map((row) => Object.assign({}, row, { kind: "direct" as const, agentId: "main" })),
    );
    sidebar.sessionKey = parent;
    sidebar.activeRouteId = "chat";
    sidebar.sidebarEntries = [`session:${parent}`];
    await selectFilter(sidebar, "owner:profile-sam");
    await settleRoster(sidebar);
    expect(sidebar.querySelector('[data-session-section="pinned"]')).toBeNull();
    expect(sidebar.sidebarEntries).toEqual([`session:${parent}`]);

    await selectFilter(sidebar, "owner:profile-ada");
    await settleRoster(sidebar);

    const pins = () =>
      expectDefined(sidebar.querySelector('[data-session-section="pinned"]'), "pinned section");
    const link = (key: string) =>
      expectDefined(
        pins().querySelector<HTMLAnchorElement>(`[data-session-key="${key}"] a`),
        `saved navigation link for ${key}`,
      );
    expect(link(parent).textContent).toContain("Ada parent");
    sidebar.onNavigate = vi.fn();
    const toggle = pins().querySelector<HTMLButtonElement>(
      `[data-child-session-toggle="${parent}"]`,
    );
    if (matchingChild) {
      const disclosure = expectDefined(toggle, "matching child disclosure");
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      disclosure.click();
      await settleRoster(sidebar);
      link(child).click();
      expect(sidebar.onNavigate).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({ pathname: "/chat/main/review" }),
      );
      await settleRoster(sidebar);
    } else {
      expect(toggle).toBeNull();
      expect(pins().querySelector(`[data-session-key="${child}"]`)).toBeNull();
    }
    expect(pins().querySelector(`[data-session-key="${hidden}"]`)).toBeNull();
    link(parent).click();
    expect(sidebar.onNavigate).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({ pathname: "/chat/main/ada-parent" }),
    );
    if (matchingChild) {
      sidebar.sidebarEntries = [];
      await settleRoster(sidebar);
      expect(sidebar.querySelector('[data-session-section="pinned"]')).toBeNull();
      expect(sidebar.querySelector(`[data-session-key="${parent}"]`)).not.toBeNull();
      sidebar.sidebarEntries = [`session:${parent}`];
      await settleRoster(sidebar);
      expect(
        pins()
          .querySelector(`[data-child-session-toggle="${parent}"]`)
          ?.getAttribute("aria-expanded"),
      ).toBe("true");
    }
  },
);

it.each(["chip", "roster"] as const)("opens an off-page pin's child in %s", async (mode) => {
  const parent = "agent:main:described-parent";
  const child = "agent:main:described-child";
  const { sidebar, sessions } = await mountRoster(
    undefined,
    [],
    undefined,
    [
      {
        key: parent,
        sessionId: "described-parent",
        agentId: "main",
        kind: "direct",
        label: "Saved parent",
        childSessions: [child],
      },
    ],
    [],
    [
      {
        key: child,
        sessionId: "described-child",
        agentId: "main",
        kind: "direct",
        label: "Saved project notes",
        category: mode === "roster" ? "Research" : undefined,
        spawnedBy: parent,
      },
    ],
  );
  patchSettings({ sidebarAgentsMode: mode });
  sidebar.sessionsGrouping = "category";
  sidebar.sidebarEntries = [`session:${parent}`];
  await settleRoster(sidebar);

  const pins = ".sidebar-recent-sessions--pinned";
  const toggle = () =>
    sidebar.querySelector<HTMLButtonElement>(`${pins} [data-child-session-toggle="${parent}"]`);
  await vi.waitFor(() => expect(toggle()?.getAttribute("aria-expanded")).toBe("false"));
  expectDefined(toggle(), "saved parent disclosure").click();

  const childLink = () =>
    sidebar.querySelector<HTMLAnchorElement>(`${pins} [data-session-key="${child}"] a`);
  await vi.waitFor(() => expect(childLink()?.textContent).toContain("Saved project notes"));
  expect(sessions.list).toHaveBeenCalledWith(expect.objectContaining({ spawnedBy: parent }));
  sidebar.onNavigate = vi.fn();
  const link = expectDefined(childLink(), "loaded child link");
  expect(link.getAttribute("href")).toBe("/chat/main/described-child");
  link.click();
  expect(sidebar.onNavigate).toHaveBeenCalledWith(
    "chat",
    expect.objectContaining({ pathname: "/chat/main/described-child" }),
  );
});

function pinRow(key: string, fields: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return { key, sessionId: key, agentId: "main", kind: "direct", ...fields };
}

it("indexes the roster once for pins while preserving each pinned root's own links", async () => {
  const { sidebar, result } = await mountRoster();
  const host = getAppSidebarOwner(sidebar.hostElement)!;
  const first = pinRow("agent:main:first", { childSessions: ["agent:main:second"] });
  const second = pinRow("agent:main:second", { childSessions: [first.key] });
  const links = vi.fn(() => ["agent:main:off-page"]);
  const unrelated = {
    ...pinRow("agent:main:other"),
    get childSessions() {
      return links();
    },
  };
  const roster = { ...result, sessions: [first, second, unrelated] };
  const referenceMemo: SidebarReferenceMemo = new SidebarProjectionMemo();
  const project = (row: GatewaySessionRow) =>
    projectSidebarSessionReference({
      host,
      row,
      agentId: "main",
      result: roster,
      navigationState: host.getSessionNavigationState(),
      resolveAttention: host.resolveSessionAttention,
      referenceMemo,
    }).session;

  for (const [root, child] of [
    [first, second],
    [second, first],
  ] as const) {
    const session = project(root);
    expect(session.childSessionKeys).toEqual([child.key]);
    expect(session.children[0]?.childSessionKeys).toEqual([]);
  }
  expect(project(pinRow("agent:main:another")).childSessionKeys).toEqual([]);
  expect(links).toHaveBeenCalledTimes(1);

  const replacement = project({ ...first, childSessions: ["agent:main:new"] });
  expect(replacement.childSessionKeys).toEqual(["agent:main:new"]);
  expect(project(second).childSessionKeys).toEqual([first.key]);
});

it("reuses unchanged off-page pin trees but refreshes their descendants when the roster changes", async () => {
  const roots = Array.from({ length: 10 }, (_, i) => pinRow(`agent:main:saved-${i}`));
  const child = pinRow("agent:main:child", { spawnedBy: roots[0]!.key, label: "Before" });
  const roster = [
    child,
    ...Array.from({ length: 199 }, (_, i) => pinRow(`agent:main:listed-${i}`)),
  ];
  const { sidebar, sessions, result } = await mountRoster(undefined, roster, undefined, roots);
  sidebar.sidebarEntries = roots.map((r) => `session:${r.key}`);
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  const read = () => owner.reconciledSidebarZone().sessionRows;
  await vi.waitFor(() => expect(read().get(roots[0]!.key)?.children[0]?.label).toBe("Before"));
  await settleRoster(sidebar);
  const warm = read();
  const project = vi.spyOn(owner.getSessionNavigationState(), "toSidebarSession");
  owner.shouldPublishSessionData();
  const next = read();
  expect(
    project.mock.calls.filter(([row]) => row.sidebarRoot && roots.some((r) => r.key === row.key)),
  ).toHaveLength(0);
  for (const root of roots) {
    expect(next.get(root.key)).toBe(warm.get(root.key));
  }
  const navigation = owner.getSessionNavigationState();
  const readNavigation = vi.spyOn(owner, "getSessionNavigationState").mockImplementation(() => ({
    ...navigation,
  }));
  const status = vi.fn(() => undefined);
  Object.defineProperty(roster.at(-1)!, "agentStatus", { configurable: true, get: status });
  try {
    read();
    expect(status).not.toHaveBeenCalled();
    expect(
      project.mock.calls.filter(([row]) => row.sidebarRoot && roots.some((r) => r.key === row.key)),
    ).toHaveLength(0);
  } finally {
    readNavigation.mockRestore();
  }
  const route = vi.spyOn(owner, "getRouteSessionKey").mockReturnValue(roster[1]!.key);
  try {
    read();
    route.mockReturnValue(roster[2]!.key);
    const selected = owner.getSessionNavigationState();
    const projectPin = vi.spyOn(selected, "toSidebarSession");
    read();
    expect(
      projectPin.mock.calls.filter(
        ([row]) => row.sidebarRoot && roots.some((root) => root.key === row.key),
      ),
    ).toHaveLength(0);
  } finally {
    route.mockRestore();
  }
  sessions.publishList({
    result: { ...result, sessions: [{ ...child, label: "After" }, ...roster.slice(1)] },
  });
  await vi.waitFor(() => expect(read().get(roots[0]!.key)?.children[0]?.label).toBe("After"));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const later = pinRow("agent:main:snoozed-child", {
      spawnedBy: roots[0]!.key,
      snoozedUntil: now + 100,
    });
    owner.sessionData.childSessionRowsByParent = { [roots[0]!.key]: [later] };
    const childKeys = () =>
      read()
        .get(roots[0]!.key)
        ?.children.map((c) => c.key);
    expect(childKeys()).not.toContain(later.key);
    clock.mockReturnValue(now + 101);
    expect(childKeys()).toContain(later.key);
  } finally {
    clock.mockRestore();
  }
});

it("expires pin visibility when a snooze ends during roster preparation", async () => {
  const { sidebar, result } = await mountRoster();
  const host = getAppSidebarOwner(sidebar.hostElement)!;
  const navigationState = host.getSessionNavigationState();
  const now = Date.now();
  const child = pinRow("agent:main:snoozed-child", { snoozedUntil: now + 1 });
  const parent = pinRow("agent:main:parent", { childSessions: [child.key] });
  const roster = { ...result, sessions: [parent, child] };
  const referenceMemo: SidebarReferenceMemo = new SidebarProjectionMemo();
  const project = () =>
    projectSidebarSessionReference({
      host,
      row: parent,
      agentId: "main",
      result: roster,
      navigationState,
      resolveAttention: host.resolveSessionAttention,
      referenceMemo,
    }).session;
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValueOnce(now)
    .mockReturnValue(now + 2);
  try {
    project();
    expect(project().childSessionKeys).toContain(child.key);
  } finally {
    clock.mockRestore();
  }
});

it.each([false, true])(
  "recovers a pin's first failed involvement lookup through the owner filter (late failure: %s)",
  async (lateFailure) => {
    const parent = "agent:main:saved-parent";
    const child = pinRow("agent:main:participated-child", {
      label: "Participated child",
      spawnedBy: parent,
    });
    const sibling = pinRow("agent:main:unrelated-child", { spawnedBy: parent });
    const { sidebar, sessions, result } = await mountRoster(
      undefined,
      [],
      undefined,
      [pinRow(parent, { childSessions: [child.key, sibling.key] })],
      [],
      [child, sibling],
    );
    let filtered = Promise.withResolvers<SessionsListResult>();
    const list = sessions.list.getMockImplementation()!;
    sessions.list.mockImplementation((query) =>
      query?.spawnedBy === parent && query.involvingMe ? filtered.promise : list(query),
    );
    sidebar.sidebarEntries = [`session:${parent}`];
    const pins = '[data-session-section="pinned"]';
    const toggle = () =>
      sidebar.querySelector<HTMLButtonElement>(`${pins} [data-child-session-toggle="${parent}"]`);
    const childRow = (key: string) => sidebar.querySelector(`${pins} [data-session-key="${key}"]`);
    const retry = () =>
      sidebar.querySelector<HTMLButtonElement>(`${pins} [data-retry-child-sessions="${parent}"]`);
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await vi.waitFor(() => expect(childRow(sibling.key)).not.toBeNull());
    const query = { ...childSessionListQuery(parent), involvingMe: true as const };
    await selectFilter(sidebar, "involving-me");
    await vi.waitFor(() => expect(sessions.sessions.listSnapshot(query).loading).toBe(true));
    if (lateFailure) {
      await selectFilter(sidebar, "owner:");
      await vi.waitFor(() => expect(childRow(sibling.key)).not.toBeNull());
    }
    filtered.reject(new Error("Could not load child chats"));
    await vi.waitFor(() => {
      const snapshot = sessions.sessions.listSnapshot(query);
      expect(snapshot.loading).toBe(false);
      if (!lateFailure) {
        expect(snapshot.error).toBe("Could not load child chats");
      }
    });
    if (!lateFailure) {
      expect(childRow(child.key)).toBeNull();
      expect(childRow(sibling.key)).toBeNull();
      await selectFilter(sidebar, "owner:");
    }
    await vi.waitFor(() => {
      expect(childRow(child.key)).not.toBeNull();
      expect(childRow(sibling.key)).not.toBeNull();
      expect(retry()).toBeNull();
    });
    filtered = Promise.withResolvers<SessionsListResult>();
    await selectFilter(sidebar, "involving-me");
    await vi.waitFor(() => expect(sessions.sessions.listSnapshot(query).loading).toBe(true));
    filtered.resolve({ ...result, sessions: [child], count: 1 });
    await vi.waitFor(() =>
      expect(childRow(child.key)?.textContent).toContain("Participated child"),
    );
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(retry()).toBeNull();
    expect(childRow(sibling.key)).toBeNull();
  },
);

it("reuses unchanged Involving me branches across pins and respects a cleared child list", async () => {
  const roots = ["one", "two"].map((id) =>
    pinRow(`agent:main:${id}`, { childSessions: [`agent:main:${id}-child`] }),
  );
  const children = roots.map((root) => pinRow(`${root.key}-child`, { spawnedBy: root.key }));
  const unrelated = pinRow("agent:main:unrelated");
  const { sidebar, sessions, result } = await mountRoster(undefined, [unrelated], undefined, roots);
  const list = sessions.list.getMockImplementation()!;
  sessions.list.mockImplementation((query) => {
    if (!query?.involvingMe || !query.spawnedBy) {
      return list(query);
    }
    const rows = children.filter((row) => row.spawnedBy === query.spawnedBy);
    return Promise.resolve({ ...result, sessions: rows, count: rows.length });
  });
  sidebar.sidebarEntries = roots.map((row) => `session:${row.key}`);
  await selectFilter(sidebar, "involving-me");
  const owner = getAppSidebarOwner(sidebar.hostElement)!;
  const read = () => {
    const rows = owner.reconciledSidebarZone().sessionRows;
    return roots.map((root) => rows.get(root.key)?.childSessionKeys);
  };
  const expected = children.map((row) => [row.key]);
  await vi.waitFor(() => expect(read()).toEqual(expected));
  await settleRoster(sidebar);
  const visibility = vi.fn(() => false);
  Object.defineProperty(unrelated, "hiddenFromInvolvingMe", {
    configurable: true,
    get: visibility,
  });
  for (let i = 0; i < 5; i++) {
    expect(read()).toEqual(expected);
  }
  expect(visibility).not.toHaveBeenCalled();
  children.shift();
  await sessions.sessions.refreshList({
    ...childSessionListQuery(roots[0]!.key),
    involvingMe: true,
  });
  await vi.waitFor(() => expect(read()).toEqual([[], expected[1]]));
});

it("keeps loaded off-window pinned children through filter changes and failed refreshes", async () => {
  const parent = "agent:main:saved-parent";
  const child = pinRow("agent:main:participated-child", {
    label: "Participated child",
    spawnedBy: parent,
  });
  const sibling = pinRow("agent:main:unrelated-child", { spawnedBy: parent });
  const rail = pinRow("agent:main:shortcut", { childSessions: ["agent:main:off-window"] });
  const leaf = pinRow("agent:main:leaf");
  const covered = pinRow("agent:main:covered", { childSessions: ["agent:main:covered-child"] });
  const { sidebar, sessions, result } = await mountRoster(
    undefined,
    [rail, leaf, covered, pinRow("agent:main:covered-child", { spawnedBy: covered.key })],
    undefined,
    [pinRow(parent, { childSessions: [child.key, sibling.key] })],
    [],
    [child, sibling],
  );
  let filtered = Promise.withResolvers<SessionsListResult>();
  const list = sessions.list.getMockImplementation()!;
  sessions.list.mockImplementation((query) =>
    query?.spawnedBy === parent && query.involvingMe ? filtered.promise : list(query),
  );
  sidebar.sidebarEntries = [
    `session:${parent}`,
    `session-rail:${rail.key}`,
    `session:${leaf.key}`,
    `session:${covered.key}`,
  ];

  const pins = ".sidebar-recent-sessions--pinned";
  const toggle = () =>
    sidebar.querySelector<HTMLButtonElement>(`${pins} [data-child-session-toggle="${parent}"]`);
  const childRow = (key: string) => sidebar.querySelector(`${pins} [data-session-key="${key}"]`);
  await vi.waitFor(() => expect(toggle()).not.toBeNull());
  toggle()!.click();
  await vi.waitFor(() => expect(childRow(sibling.key)).not.toBeNull());

  await selectFilter(sidebar, "involving-me");
  await settleRoster(sidebar);
  expect(childRow(sibling.key)).toBeNull();
  expect(toggle()).toBeNull();
  filtered.resolve({ ...result, sessions: [child], count: 1 });

  await vi.waitFor(() => expect(toggle()).not.toBeNull());
  if (toggle()!.getAttribute("aria-expanded") === "false") {
    toggle()!.click();
  }
  await vi.waitFor(() => expect(childRow(child.key)?.textContent).toContain("Participated child"));
  expect(childRow(sibling.key)).toBeNull();
  expect(
    sessions.list.mock.calls.flatMap(([query]) =>
      query?.involvingMe && query.spawnedBy ? [query.spawnedBy] : [],
    ),
  ).toEqual([parent]);

  const query = { ...childSessionListQuery(parent), involvingMe: true };
  await selectFilter(sidebar, "owner:");
  await settleRoster(sidebar);
  filtered = Promise.withResolvers<SessionsListResult>();
  await selectFilter(sidebar, "involving-me");
  const refresh = sessions.sessions.refreshList(query);
  filtered.reject(new Error("Could not refresh child chats"));
  await refresh;
  await settleRoster(sidebar);
  expect(childRow(child.key)?.textContent).toContain("Participated child");
  expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
  expect(childRow(sibling.key)).toBeNull();
  expect(
    sidebar.querySelector(
      `${pins} [data-child-session-error], ${pins} [data-retry-child-sessions]`,
    ),
  ).toBeNull();

  filtered = Promise.withResolvers<SessionsListResult>();
  const clear = sessions.sessions.refreshList(query);
  filtered.resolve({ ...result, sessions: [], count: 0 });
  await clear;
  await vi.waitFor(() => {
    expect(childRow(child.key)).toBeNull();
    expect(toggle()).toBeNull();
  });
  sidebar.sidebarEntries = [];
  await settleRoster(sidebar);
  expect(sessions.sessions.listSnapshot(query).result).toBeNull();
});

it("keeps an expanded pin's off-page grandchild only when it involves the viewer", async () => {
  const parent = "agent:main:planning";
  const child = "agent:main:project";
  const review = pinRow("agent:main:review", { spawnedBy: child, label: "Review notes" });
  const other = pinRow("agent:main:travel", { spawnedBy: child });
  const middle = pinRow(child, { spawnedBy: parent, childSessions: [review.key, other.key] });
  const { sidebar, sessions, result } = await mountRoster(undefined, [middle], undefined, [
    pinRow(parent, { childSessions: [child] }),
  ]);
  const list = sessions.list.getMockImplementation()!;
  sessions.list.mockImplementation((query) => {
    if (!query?.spawnedBy) {
      return list(query);
    }
    const rows =
      query.spawnedBy === child ? (query.involvingMe ? [review] : [review, other]) : [middle];
    return Promise.resolve({ ...result, sessions: rows, count: rows.length });
  });
  sidebar.sidebarEntries = [`session:${parent}`];
  const pins = '[data-session-section="pinned"]';
  const toggle = (key: string) =>
    sidebar.querySelector<HTMLButtonElement>(`${pins} [data-child-session-toggle="${key}"]`);
  const row = (key: string) => sidebar.querySelector(`${pins} [data-session-key="${key}"]`);
  for (const key of [parent, child]) {
    const button = await vi.waitFor(() => expectDefined(toggle(key), "branch disclosure"));
    button.click();
  }
  await vi.waitFor(() => expect(row(other.key)).not.toBeNull());
  expect(row(review.key)?.textContent).toContain("Review notes");
  await selectFilter(sidebar, "involving-me");
  await settleRoster(sidebar);
  await vi.waitFor(() => {
    expect(row(other.key)).toBeNull();
    expect(row(review.key)?.textContent).toContain("Review notes");
    expect(toggle(child)?.getAttribute("aria-expanded")).toBe("true");
  });
});

it("uses the accepted roster, not the chip window, for a pin's child membership", async () => {
  const parent = "agent:main:project";
  const admitted = pinRow("agent:main:participated-child", { spawnedBy: parent });
  const unrelated = pinRow("agent:main:unrelated-child", { spawnedBy: parent });
  const root = pinRow(parent, { childSessions: [admitted.key, unrelated.key] });
  const { sidebar, sessions, result } = await mountRoster(
    undefined,
    [unrelated],
    undefined,
    [root],
    [],
    [admitted, unrelated],
  );
  vi.spyOn(sidebar.sessionData, "resultForAgent").mockReturnValue(result);
  const list = sessions.list.getMockImplementation()!;
  sessions.list.mockImplementation((query) =>
    query?.involvingMe && query.archivedFilter === "all"
      ? Promise.resolve({ ...result, sessions: [admitted] })
      : query?.involvingMe && query.spawnedBy
        ? Promise.resolve({ ...result, count: 0, sessions: [] })
        : list(query),
  );
  patchSettings({ sidebarAgentsMode: "roster" });
  sidebar.sidebarEntries = [`session:${parent}`];
  await settleRoster(sidebar);
  await selectFilter(sidebar, "involving-me");
  const pins = sidebar.querySelector(".sidebar-recent-sessions--pinned")!;
  const toggle = await vi.waitFor(() =>
    expectDefined(
      pins.querySelector<HTMLButtonElement>(`[data-child-session-toggle="${parent}"]`),
      "saved parent disclosure",
    ),
  );
  if (toggle.getAttribute("aria-expanded") === "false") {
    toggle.click();
  }
  await vi.waitFor(() =>
    expect(pins.querySelector(`[data-session-key="${admitted.key}"]`)).not.toBeNull(),
  );
  expect(pins.querySelector(`[data-session-key="${unrelated.key}"]`)).toBeNull();
});

it("shows a saved pin's real name on New session when the previous selection is off-page", async () => {
  const key = "agent:main:dashboard:release-planning";
  const { sidebar } = await mountRoster(undefined, [], undefined, [
    pinRow(key, { label: "Release planning" }),
  ]);
  patchSettings({ sidebarAgentsMode: "chip" });
  sidebar.sessionKey = key;
  sidebar.activeRouteId = "new-session";
  sidebar.sidebarEntries = [`session:${key}`];
  const link = () =>
    sidebar.querySelector(`[data-session-section="pinned"] [data-session-key="${key}"] a`);
  await vi.waitFor(() => expect(link()?.textContent).toContain("Release planning"));
  expect(link()?.hasAttribute("aria-busy")).toBe(false);
});

it("keeps a descriptor-only pin navigable without inventing a child row", async () => {
  const parent = "agent:main:described-parent";
  const child = "agent:main:unavailable-child";
  const { sidebar } = await mountRoster(undefined, [], undefined, [
    {
      key: parent,
      sessionId: "described-parent",
      agentId: "main",
      kind: "direct",
      label: "Saved parent",
      childSessions: [child],
    },
  ]);
  patchSettings({ sidebarAgentsMode: "chip" });
  sidebar.sidebarEntries = [`session:${parent}`];
  await settleRoster(sidebar);

  const pins = ".sidebar-recent-sessions--pinned";
  const parentLink = () =>
    sidebar.querySelector<HTMLAnchorElement>(`${pins} [data-session-key="${parent}"] a`);
  await vi.waitFor(() => expect(parentLink()?.textContent).toContain("Saved parent"));
  expect(sidebar.querySelector(`${pins} [data-session-key="${child}"]`)).toBeNull();
  sidebar.onNavigate = vi.fn();
  parentLink()!.click();
  expect(sidebar.onNavigate).toHaveBeenCalledWith(
    "chat",
    expect.objectContaining({ pathname: "/chat/main/described-parent" }),
  );
});
