import { expect, it } from "vitest";
import { SIDEBAR_NAVIGATION_VIEWS } from "../app-navigation.ts";
import { captureBootRoster } from "../lib/sessions/session-boot-roster.ts";
import { sessionsResult } from "../lib/sessions/session-capability.test-support.ts";
import { markSidebarRoute } from "./app-sidebar-route-selection.ts";
import {
  pageSnapshotNavigation,
  restoreSnapshotNavigation,
} from "./app-sidebar-session-navigation-logic.ts";
import { projectSidebarSession } from "./app-sidebar-session-navigation.test-support.ts";
import type { SidebarInboxEntry } from "./sidebar-attention-entries.ts";
import { inboxMention } from "./sidebar-inbox.test-support.ts";
import {
  parseSidebarSnapshot,
  restoreSnapshotSession,
  snapshotSections,
  snapshotSessions,
  snapshotIssuesCount,
} from "./sidebar-snapshot-model.ts";
import { sidebarSnapshot as model } from "./sidebar-snapshot.test-support.ts";

function captureRoster(rows: Parameters<typeof sessionsResult>[0]) {
  return captureBootRoster({
    result: sessionsResult(rows, 1),
    agentId: "main",
    groups: [],
    groupSettings: [],
    sectionOrder: [],
    loading: false,
    error: null,
  });
}
function displayRow(key: string, label: string, pinned = false) {
  return restoreSnapshotSession({ key, label, pinned, isChild: false, children: [] });
}
const parse = (patch: Record<string, unknown>) => parseSidebarSnapshot({ ...model, ...patch });

it.each(SIDEBAR_NAVIGATION_VIEWS)("saves a sidebar snapshot taken on the %s view", (view) => {
  expect(parse({ navigationView: view })?.navigationView).toBe(view);
});

it("preserves a pinned session's snooze deadline through the saved sidebar snapshot", () => {
  const row = { ...displayRow("agent:main:snoozed", "Snoozed pin", true), snoozedUntil: 20_000 };
  const saved = parse({ pinnedSessions: snapshotSessions([row]) });
  expect(saved).not.toBeNull();
  const restored = restoreSnapshotSession(saved!.pinnedSessions[0]!);
  expect(restored.snoozedUntil).toBe(row.snoozedUntil);
  expect(restored.pinned).toBe(true);
});

it("retains pin action geometry without restoring mutation authority", () => {
  const rows = [
    { key: "agent:main:dashboard:root", parentSessionKey: "agent:main:main" },
    { key: "agent:main:subagent:run", sidebarRoot: true },
    { key: "agent:main:promoted", spawnedBy: "agent:main:parent" },
    { key: "agent:main:promoted-root", spawnedBy: "agent:main:parent", sidebarRoot: true },
  ].map((row) => projectSidebarSession(row));
  const saved = parse({ pinnedSessions: structuredClone(snapshotSessions(rows)) });
  expect(saved).not.toBeNull();
  const restored = saved!.pinnedSessions.map((row) => restoreSnapshotSession(row));
  expect(restored.every((row) => !row.pinnable)).toBe(true);
  const recaptured = parse({ pinnedSessions: snapshotSessions(restored) });
  expect(recaptured!.pinnedSessions.map((row) => row.state?.pinnable !== false)).toEqual([
    true,
    false,
    false,
    true,
  ]);
});

it("retains a collapsed parent's disclosure without inventing loaded children", () => {
  const row = projectSidebarSession({
    key: "agent:main:parent",
    childSessions: ["agent:main:child", "agent:main:dashboard:incognito-private"],
  });
  const saved = parse({ pinnedSessions: structuredClone(snapshotSessions([row])) });
  const restored = restoreSnapshotSession(saved!.pinnedSessions[0]!);
  expect(restored.children).toEqual([]);
  expect(restored.childSessionKeys).toEqual([]);
  expect(restored.snapshot).toMatchObject({ childCount: 1 });
  const recaptured = snapshotSessions([restored]);
  expect(recaptured[0]?.state).toMatchObject({ childCount: 1 });
});

it.each(["none", "error"] as const)(
  "restores only own failure attention (%s) from older snapshots",
  (ownAttention) => {
    const restored = restoreSnapshotSession({
      key: "agent:main:parent",
      label: "Parent",
      pinned: false,
      isChild: false,
      children: [],
      state: { attention: "error", ownAttention, subagentSummary: { attention: "error" } },
    });
    expect(restored.attention.kind).toBe(ownAttention);
    expect(restored.subagentSummary?.attention.kind).toBe("none");
  },
);

it("omits private session contributions from the saved Inbox count", () => {
  const incognito = "agent:main:dashboard:incognito-private";
  const outbox: SidebarInboxEntry = {
    type: "outbox",
    category: "system",
    severity: "warning",
    dismissal: null,
    requiresAction: true,
    id: "public",
    sessionKey: "agent:main:public",
    held: true,
    command: false,
  };
  const approval: SidebarInboxEntry = {
    type: "approval",
    category: "approvals",
    severity: "warning",
    dismissal: null,
    requiresAction: true,
    approval: {
      id: "approval",
      kind: "exec",
      request: { command: "synthetic", sessionKey: incognito },
      createdAtMs: 0,
      expiresAtMs: 1,
    },
  };
  expect(
    snapshotIssuesCount([
      outbox,
      { ...outbox, id: "private", sessionKey: incognito },
      approval,
      {
        ...approval,
        approval: {
          ...approval.approval,
          request: { command: "synthetic", sessionKey: "agent:main:parent" },
          sourceSessionKey: incognito,
        },
      },
      {
        type: "mention",
        category: "mentions",
        severity: "neutral",
        dismissal: null,
        requiresAction: true,
        mention: { ...inboxMention("private"), sessionKey: incognito },
      },
      { ...outbox, id: "quiet", requiresAction: false },
    ]),
  ).toBe(1);
});

it("roundtrips hidden-run child queries without retaining incognito parent keys", () => {
  const parent = displayRow("agent:main:parent", "Parent");
  const child = displayRow("agent:main:child", "Child");
  const hiddenRun = "agent:main:subagent:review";
  const incognitoRun = "agent:main:subagent:incognito-private";
  const captured = snapshotSessions([
    { ...parent, children: [child], childLoadParentKeys: [parent.key, hiddenRun, incognitoRun] },
  ]);
  expect(captured[0]?.childLoadParentKeys).toEqual([parent.key, hiddenRun]);
  const saved = parseSidebarSnapshot(structuredClone({ ...model, pinnedSessions: captured }));
  expect(saved).not.toBeNull();
  const restored = restoreSnapshotSession(saved!.pinnedSessions[0]!);
  expect(restored.childLoadParentKeys).toEqual([parent.key, hiddenRun]);
  expect(restored.children.map((row) => row.key)).toEqual([child.key]);
  const legacyParent = { ...captured[0], childLoadParentKeys: undefined };
  expect(parseSidebarSnapshot({ ...model, pinnedSessions: [legacyParent] })).toBeNull();
  expect(
    parseSidebarSnapshot({ ...model, pinnedSessions: [{ ...legacyParent, children: [] }] }),
  ).not.toBeNull();
  expect(
    parseSidebarSnapshot({
      ...model,
      pinnedSessions: [{ ...captured[0], childLoadParentKeys: [parent.key, incognitoRun] }],
    }),
  ).toBeNull();
});

it("keeps primary routing and header facts in the display snapshot without private or live authority", () => {
  const stable = {
    key: "agent:main:dashboard:cedar",
    kind: "direct" as const,
    displayName: "Cedar",
    boardFace: "dashboard" as const,
    boardPresentation: "expanded" as const,
    workspaceDir: "/synthetic/workspace",
  };
  const roster = captureRoster([
    { ...stable, sharingRole: "owner", hasActiveRun: true, activeModel: "stale-model" },
    { key: "agent:main:private", kind: "direct", incognito: true, label: "Private title" },
  ]);
  const saved = parse({ roster });
  expect(saved?.roster?.result.sessions).toEqual([stable]);
  expect(
    parseSidebarSnapshot({
      ...saved,
      roster: { ...roster, result: sessionsResult([{ ...stable, incognito: true }], 1) },
    }),
  ).toBeNull();
});

it("admits the sidebar after the live roster grows beyond the boot window", () => {
  const sessions = Array.from({ length: 240 }, (_, index) => ({
    key: `agent:main:session-${index}`,
    kind: "direct" as const,
    label: `Session ${index}`,
  }));
  const saved = parse({ roster: captureRoster(sessions) });
  expect(saved?.roster?.result.sessions).toEqual(sessions.slice(0, 200));
});

it("keeps display data without persisting authority, executable plugins, or watched sessions", () => {
  const plugin = { key: "reports/main", pluginId: "reports", id: "main", label: "Reports" };
  const card = { id: "main", name: "Harbor", mainKey: "agent:main:main" };
  const admitted = parseSidebarSnapshot({
    ...model,
    token: "synthetic-secret",
    footer: { ...model.footer, scopes: ["operator.admin"] },
    plugins: [{ ...plugin, mount() {} }],
    cards: [{ ...card, activeNow: true, lastActiveAt: 99 }],
  });
  expect(admitted?.footer).toEqual(model.footer);
  expect(admitted?.plugins).toEqual([plugin]);
  expect(admitted?.cards).toEqual([card]);
  expect(admitted).not.toHaveProperty("token");
  expect(
    parse({ onlineUsers: [{ id: "operator", watchedSessions: ["private-session"] }] }),
  ).toBeNull();
});

it("excludes incognito roots and descendants and restores no live mutation facts", () => {
  const row = displayRow("agent:main:visible", "Project", true);
  const privateRow = { ...row, key: "agent:main:private", incognito: true };
  const publicChild = { ...row, key: "agent:main:child", children: [] };
  const captured = snapshotSessions(
    [
      {
        ...row,
        children: [privateRow, publicChild],
        sharingRole: "owner",
        activeRunIds: ["live-run"],
      },
      privateRow,
    ],
    (current) => ({
      childrenDisplayMode: "expanded-by-user",
      snapshotSubtitle:
        current.key === row.key ? { subtitle: "Private child approval details" } : undefined,
    }),
  );
  expect(captured).toHaveLength(1);
  expect(captured[0]?.children.map((child) => child.key)).toEqual([publicChild.key]);
  expect(captured[0]?.childrenDisplayMode).toBe("expanded-by-user");
  expect(captured[0]?.snapshotSubtitle).toBeUndefined();
  const restored = restoreSnapshotSession(captured[0]!);
  expect(restored).toMatchObject({ pinnable: false });
  expect([restored.sharingRole, restored.activeRunIds]).toEqual([undefined, undefined]);
});

it("restores visible unread, activity and glyph facts without retaining attention text or run authority", () => {
  const row = {
    ...displayRow("agent:main:visible", "Project"),
    unread: true,
    hasActiveRun: true,
    hasAutomation: true,
    attention: {
      kind: "agent",
      icon: "key",
      note: "Private status text",
      sourceSessionKey: "another-session",
    } as const,
    ownAttention: { kind: "none" } as const,
    runningChildCount: 2,
  };
  const [saved] = snapshotSessions([row]);
  const parsed = parseSidebarSnapshot({ ...model, pinnedSessions: [saved] });
  expect(parsed).not.toBeNull();
  const restored = restoreSnapshotSession(parsed!.pinnedSessions[0]!);
  expect(restored).toMatchObject({
    unread: true,
    hasAutomation: true,
    isRunVisuallyActive: true,
    runningChildCount: 2,
    hasActiveRun: false,
    attention: { kind: "agent", icon: "key", note: "" },
    ownAttention: { kind: "none" },
  });
  expect(JSON.stringify(parsed)).not.toMatch(/Private status text|another-session/);
  expect(
    parseSidebarSnapshot({
      ...model,
      pinnedSessions: [{ ...saved, state: { attention: { kind: "agent" } } }],
    }),
  ).toBeNull();
});

it("omits incognito-only section metadata and counts while preserving existing empty groups", () => {
  const visible = displayRow("agent:main:public", "Public");
  const hidden = { ...visible, key: "agent:main:private", incognito: true };
  type Section = Parameters<typeof snapshotSections>[0][number];
  const section = (
    id: Section["id"],
    rows: Section["rows"],
    extra: Partial<Section> = {},
  ): Section => ({
    id,
    rows,
    totalRowCount: rows.length,
    visibleRowCount: rows.length,
    visibleLimit: 10,
    collapsedVisibleRowCount: rows.length,
    renderHeader: true,
    ...extra,
  });
  const sections = [
    section("project:private-path", [hidden], {
      project: { name: "Private project", path: "/private/project" },
    }),
    section("person:private-person", [hidden], {
      personOwner: { type: "human", id: "private-person", label: "Private person" },
    }),
    section("category:shared", [visible, hidden], { category: "Shared" }),
    section("category:empty", [], { category: "Empty" }),
  ];
  const captured = snapshotSections(
    sections,
    new Set([...sections.map(({ id }) => id), "online", "pinned", "category:gone"]),
  );
  const serialized = JSON.stringify(captured);
  const admitted = parse(JSON.parse(serialized));
  expect(admitted?.sections.map(({ id }) => id)).toEqual(["category:shared", "category:empty"]);
  expect(admitted?.sections[0]).toMatchObject({
    totalRowCount: 1,
    visibleRowCount: 1,
    collapsedVisibleRowCount: 1,
  });
  expect(admitted?.sections[1]?.totalRowCount).toBe(0);
  expect(admitted?.collapsedSections).toEqual([
    "category:shared",
    "category:empty",
    "online",
    "pinned",
  ]);
  expect(JSON.stringify(admitted)).not.toContain("private");
});

function legacySection(id: string, keys: string[]) {
  return {
    id,
    rows: snapshotSessions(keys.map((key) => displayRow(key, key))),
    totalRowCount: keys.length,
    visibleRowCount: id === "work" ? 0 : keys.length,
    visibleLimit: 15,
    collapsedVisibleRowCount: Math.min(keys.length, 15),
    renderHeader: true,
  };
}

it("restores mixed cached chats in activity order and preserves personal pins and collapse", () => {
  const chat = "agent:main:chat",
    repo = "agent:main:repo",
    pin = "agent:main:pin";
  const roster = captureRoster([
    { key: chat, kind: "direct", updatedAt: 1 },
    { key: repo, kind: "direct", updatedAt: 2 },
  ]);
  const pinnedSessions = snapshotSessions([displayRow(pin, "Pin", true)]);
  const saved = {
    roster,
    sections: [
      legacySection("ungrouped", [chat]),
      { ...legacySection("work", [repo]), work: true },
    ],
    collapsedSections: ["work", "online"],
  };
  const restored = parse(saved);
  expect(restored?.roster).toEqual(roster);
  expect(restored?.collapsedSections).toEqual(["online"]);
  expect(restored?.sections).toMatchObject([
    {
      id: "ungrouped",
      renderHeader: false,
      totalRowCount: 2,
      visibleRowCount: 2,
      collapsedVisibleRowCount: 2,
      rows: [{ key: repo }, { key: chat }],
    },
  ]);
  expect(parseSidebarSnapshot(restored)).toEqual(restored);
  const pinned = parse({
    ...saved,
    pinnedSessions,
    entries: [`session:${pin}`],
    collapsedSections: ["work", "ungrouped"],
  });
  expect(pinned?.pinnedSessions).toEqual(pinnedSessions);
  expect(pinned?.sections).toMatchObject([
    { renderHeader: true, visibleRowCount: 0, totalRowCount: 2 },
  ]);
});

it("restores a full page of cached work chats at the missing Other position", () => {
  const work = legacySection(
    "work",
    Array.from({ length: 20 }, (_, i) => `agent:main:${i}`),
  );
  const groups = legacySection("groups", ["agent:main:team"]);
  const restored = parse({ sections: [groups, work] });
  expect(restored?.sections.map(({ id }) => id)).toEqual(["ungrouped", "groups"]);
  expect(restored?.sections[0]).toMatchObject({
    renderHeader: true,
    totalRowCount: 20,
    visibleRowCount: 15,
    collapsedVisibleRowCount: 15,
  });
  expect(restored?.sections[0]?.rows).toHaveLength(20);
  if (!restored) {
    throw new Error("Missing restored sidebar");
  }
  const selected = "agent:main:19";
  const nav = restoreSnapshotNavigation(restored);
  const route = markSidebarRoute(selected, selected);
  const page = pageSnapshotNavigation(nav, route, undefined, false).sections[0]?.rows;
  expect(page).toHaveLength(15);
  expect(page?.at(-1)?.key).toBe(selected);
  expect(pageSnapshotNavigation(nav, route, undefined, true).sections[0]?.rows).toHaveLength(20);
  const expanded = pageSnapshotNavigation(nav, route, 30, false);
  expect(expanded.sections[0]?.rows).toHaveLength(20);
  expanded.sections[0]!.visibleLimit = 15;
  expect(pageSnapshotNavigation(expanded, route, undefined, false)).toBe(expanded);
  expect(pageSnapshotNavigation(expanded, route, 15, false).sections[0]?.rows).toHaveLength(15);
  const roster = captureRoster([]);
  const reordered = parse({
    roster: { ...roster, sectionOrder: ["groups", "ungrouped"] },
    sections: [{ ...work, visibleLimit: 30 }, groups],
  });
  expect(reordered?.sections.map(({ id }) => id)).toEqual(["groups", "ungrouped"]);
  expect(reordered?.sections[1]?.visibleRowCount).toBe(20);
});

it("retains the live total for a partially saved legacy list after reconnect", () => {
  const keys = Array.from({ length: 20 }, (_, i) => `agent:main:saved-${i}`);
  const restored = parse({
    sections: [
      { ...legacySection("ungrouped", keys.slice(0, 15)), totalRowCount: 20 },
      legacySection("work", keys.slice(15)),
    ],
  });
  if (!restored) {
    throw new Error("Missing saved sessions");
  }
  expect(restoreSnapshotNavigation(restored).sections[0]?.totalRowCount).toBe(20);
  expect(restoreSnapshotNavigation(restored, true).sections[0]?.totalRowCount).toBe(25);
});

it("drops collapse state for Other only when its last peer disappears", () => {
  const sections = [
    legacySection("ungrouped", ["agent:main:chat"]),
    legacySection("work", ["agent:main:repo"]),
  ];
  const collapsedSections = ["work", "ungrouped", "online"];
  expect(parse({ sections, collapsedSections })?.collapsedSections).toEqual(["online"]);
  expect(
    parse({
      sections: [...sections, legacySection("groups", ["agent:main:team"])],
      collapsedSections,
    })?.collapsedSections,
  ).toEqual(["ungrouped", "online"]);
});

it.each([false, true])(
  "retains visible chats until explicit collapse (newer work chat: %s)",
  (newer) => {
    const chats = Array.from({ length: 16 }, (_, i) => `agent:main:retained-${i}`);
    const repo = "agent:main:repo";
    const roster = captureRoster([
      ...chats.map((key, i) => ({ key, kind: "direct" as const, updatedAt: 100 - i })),
      { key: repo, kind: "direct", updatedAt: newer ? 200 : 1 },
    ]);
    const saved = parse({
      roster,
      sections: [legacySection("ungrouped", chats), legacySection("work", [repo])],
      collapsedSections: ["work"],
    });
    if (!saved) {
      throw new Error("Missing mixed snapshot");
    }
    const nav = restoreSnapshotNavigation(saved);
    const route = markSidebarRoute(null, null);
    const page = (limit?: number) =>
      pageSnapshotNavigation(nav, route, limit, false).sections[0]?.rows;
    expect(page()?.map((row) => row.key)).toEqual(newer ? [repo, ...chats] : chats);
    expect(page(15)).toHaveLength(15);
    const selected = markSidebarRoute(repo, repo);
    const selectedPage = (limit?: number) =>
      pageSnapshotNavigation(nav, selected, limit, false).sections[0]?.rows.map((row) => row.key);
    expect(selectedPage()).toEqual(newer ? [repo, ...chats] : [...chats, repo]);
    expect(selectedPage(15)).toHaveLength(15);
    expect(selectedPage(15)).toContain(repo);
  },
);
