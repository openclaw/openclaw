import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectSessionGroupId } from "../lib/sessions/grouping.ts";
import { runningRow as makeRunningRow } from "../test-helpers/app-sidebar-session-narration.ts";
import { sidebarVisibleRowsInOrder } from "./app-sidebar-personal-navigation.ts";
import { markSidebarRoute, NO_SIDEBAR_ROUTE_SELECTION } from "./app-sidebar-route-selection.ts";
import {
  runningChildFeedback,
  SidebarSessionProjection,
} from "./app-sidebar-session-projection.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { snapshotSections } from "./sidebar-snapshot-model.ts";

type ProjectionInput = Parameters<SidebarSessionProjection["project"]>[0];

const connectionIdentity = {};
const listSource = {};

let projection: SidebarSessionProjection;
beforeEach(() => {
  projection = new SidebarSessionProjection();
});
afterEach(() => vi.restoreAllMocks());

it("reuses the held Home lookup across routed lineage changes", () => {
  const key = vi.fn(() => " AGENT:MAIN:MAIN ");
  const home = {
    get key() {
      return key();
    },
    kind: "direct" as const,
    updatedAt: 1,
  };
  const rows = [home];
  expect(projection.mainSessionRow("main", rows, null)).toBe(home);
  key.mockClear();
  expect(
    projection.mainSessionRow("main", rows, {
      key: "agent:main:other",
      kind: "direct",
      updatedAt: 1,
    }),
  ).toBe(home);
  expect(projection.mainSessionRow("main", rows, null)).toBe(home);
  expect(key).not.toHaveBeenCalled();
  const successor = { key: "agent:main:main", kind: "direct" as const, updatedAt: 2 };
  expect(projection.mainSessionRow("main", [successor], null)).toBe(successor);
  expect(projection.mainSessionRow("agent:work:main", rows, successor)).toBeNull();
  expect(projection.mainSessionRow("main", [], successor)).toBe(successor);
});

it("reuses one roster across interleaved Home keys without holding lineage", () => {
  const key = vi.fn(() => "agent:main:chat");
  const chat = {
    get key() {
      return key();
    },
    kind: "direct" as const,
  };
  const main = { key: "main", kind: "direct" as const };
  const work = { ...main, key: "AGENT:WORK:MAIN" };
  const rows = [main, chat, work, { ...work, key: "agent:work:main" }];
  const missing = { ...main, key: "agent:other:main" };

  expect(projection.mainSessionRow("agent:main:main", rows, null)).toBe(main);
  expect(key).not.toHaveBeenCalled();
  expect(projection.mainSessionRow("agent:work:main", rows, null)).toBe(work);
  expect(projection.mainSessionRow(missing.key, rows, missing)).toBe(missing);
  expect(key).toHaveBeenCalledTimes(1);
  key.mockClear();
  expect(projection.mainSessionRow("agent:main:main", rows, null)).toBe(main);
  expect(projection.mainSessionRow(missing.key, rows, null)).toBeNull();
  expect(projection.mainSessionRow("agent:work:main", rows, null)).toBe(work);
  expect(key).not.toHaveBeenCalled();
  expect(projection.mainSessionRow(missing.key, [missing, chat, work, main], null)).toBe(missing);
  expect(key).not.toHaveBeenCalled();
  expect(projection.mainSessionRow(missing.key, [...rows, missing], null)).toBe(missing);
});

const project = (rows: SidebarRecentSession[], overrides: Partial<ProjectionInput> = {}) =>
  projection.project(projectionInput(rows, overrides));
const sectionIds = (rows: SidebarRecentSession[], overrides: Partial<ProjectionInput>) =>
  project(rows, overrides).sections.map(({ id }) => id);
const runningRow = (overrides: Partial<SidebarRecentSession> = {}) =>
  sessionRow("running", { hasActiveRun: true, activeRunIds: ["run-one"], ...overrides });
const parentRow = (...childSessionKeys: string[]) => sessionRow("parent", { childSessionKeys });
const subtitleEnvironment = (sidebarLiveActivity = true): ProjectionInput["subtitle"] => ({
  sidebarLiveActivity,
  showPreview: true,
});

function sessionRow(
  key: string,
  overrides: Partial<SidebarRecentSession> = {},
): SidebarRecentSession {
  const { updatedAt: _updatedAt, startedAt: _startedAt, ...row } = makeRunningRow(key);
  return { ...row, label: key, hasActiveRun: false, ...overrides };
}

function projectionInput(
  rows: SidebarRecentSession[],
  overrides: Partial<ProjectionInput> = {},
): ProjectionInput {
  return {
    rows,
    route: NO_SIDEBAR_ROUTE_SELECTION,
    grouping: "category",
    knownGroups: [],
    collapsedSections: new Set(),
    emptyGroupsMode: "filtering",
    showEmptyOther: false,
    draggingPinToOther: false,
    ownerFilter: null,
    visibleSessionLimits: new Map(),
    sortMode: "created",
    statusFilter: "active",
    agentId: "main",
    connectionIdentity,
    listSource,
    listLoaded: true,
    subtitle: subtitleEnvironment(),
    ...overrides,
  };
}

it("finds working chats across collapsed groups, page limits and pins without changing the list", () => {
  const idle = Array.from({ length: 20 }, (_, i) => sessionRow("idle-" + i));
  const nested = sessionRow("nested", { hasActiveRun: true, isChild: true });
  const pin = sessionRow("pin", { hasActiveRun: true });
  const work = runningRow();
  const rows = [
    ...idle,
    sessionRow("queued", { hasActiveRun: true, status: "queued" }),
    work,
    pin,
    sessionRow("parent", { children: [nested], childSessionKeys: [nested.key] }),
    sessionRow("delegated", {
      category: "Work",
      subagentSummary: {
        attention: work.attention,
        runningChildCount: 1,
        hasRunningDescendant: true,
      },
    }),
    sessionRow("waiting", { runningChildCount: 1, queuedChildCount: 1 }),
  ];
  const options = {
    collapsedSections: new Set(["category:Work", "pinned"]),
    knownGroups: ["Work"],
    referencedRows: [pin],
    pinnedKeys: new Set([pin.key]),
  };
  const original = project(rows, options).visibleRows;
  expect(original).not.toContain(work);
  const filtered = project(rows, { ...options, runningOnly: true });
  expect(filtered.visibleRows.map((row) => row.key).toSorted()).toEqual([
    "delegated",
    "nested",
    "pin",
    "running",
  ]);
  expect(project(rows, options).visibleRows).toEqual(original);
});

it("keeps failed reads with their matching chat when the source of activity changes", () => {
  const child = runningRow({ key: "notes", label: "Notes", isChild: true });
  const errors = new Map([
    ["worker", "Worker unavailable"],
    ["member", "Membership unavailable"],
    [child.key, "Notes unavailable"],
  ]);
  const feedback = (parent: SidebarRecentSession) => {
    const { runningChildParents } = project([parent], { runningOnly: true });
    return runningChildFeedback(
      {
        childSessionErrorsByParent: errors,
        loadingChildSessionKeys: new Set(),
        loadedChildSessionKeys: new Set([parent.key]),
      },
      runningChildParents,
    );
  };
  const chat = runningRow({
    label: "Review notes",
    children: [child],
    childSessionKeys: [child.key],
    childLoadParentKeys: ["running", "worker"],
    involvementParentKeys: ["worker", "member", child.key],
  });
  const both = {
    failed: [
      { label: chat.label, keys: ["worker", "member"] },
      { label: child.label, keys: [child.key] },
    ],
    pending: false,
  };
  expect(feedback(chat)).toEqual(both);
  const idleChild = { ...child, hasActiveRun: false, activeRunIds: [] };
  const branch = { ...chat, children: [idleChild] };
  expect(feedback(branch)).toEqual({
    failed: [{ label: chat.label, keys: ["worker", "member", child.key] }],
    pending: false,
  });
  const group = runningRow({
    key: "group",
    label: "Group",
    children: [idleChild],
    childSessionKeys: [child.key],
  });
  expect(feedback({ ...chat, children: [group] }).failed).toEqual([
    { label: chat.label, keys: ["worker", "member"] },
    { label: group.label, keys: [child.key] },
  ]);
  const quiet = { ...group, hasActiveRun: false, activeRunIds: [] };
  expect(feedback({ ...chat, children: [quiet] })).toEqual(feedback(branch));
  const idle = { ...chat, hasActiveRun: false, activeRunIds: [] };
  expect(feedback({ ...idle, hasActiveSubagentRun: true })).toEqual(both);
  expect(feedback(idle).failed).toEqual([{ label: child.label, keys: [child.key] }]);
});

it("ignores an open run waiting for its own answer, not independent work", () => {
  const question = { kind: "question", requests: [] } as const;
  const waiting = runningRow({ key: "waiting", attention: question });
  const delegated = runningRow({
    key: "delegated",
    attention: question,
    ownAttention: question,
    subagentSummary: { attention: question, runningChildCount: 1, hasRunningDescendant: true },
  });
  const working = runningRow({
    key: "working",
    attention: question,
    ownAttention: { kind: "none" },
  });
  const filtered = project([waiting, delegated, working], { runningOnly: true });
  expect(filtered.visibleRows.map((row) => row.key).toSorted()).toEqual(["delegated", "working"]);
});

it("uses the displayed project-group order without counting a collapsed slice as a lost page", () => {
  const crabbox = { kind: "workspace", name: "Crabbox", path: "/repo/Crabbox" } as const;
  const openclaw = { kind: "workspace", name: "OpenClaw", path: "/repo/OpenClaw" } as const;
  const rows = [
    sessionRow("oc-review", { workContext: openclaw, category: "Review" }),
    sessionRow("cb-review", { workContext: crabbox, category: "Review" }),
    sessionRow("oc-direct", { workContext: openclaw }),
  ];
  const result = project(rows, {
    grouping: "project",
    nestProjectGroups: true,
    collapsedSections: new Set([projectSessionGroupId(crabbox.path, "Review")]),
  });
  expect(result.visibleRows.map(({ label }) => label)).toEqual(["oc-direct", "oc-review"]);
  expect(
    result.sections
      .filter((section) => section.project)
      .map(({ totalRowCount, visibleRowCount }) => [totalRowCount, visibleRowCount]),
  ).toEqual([
    [1, 1],
    [2, 2],
  ]);
});

const narrate = (session: SidebarRecentSession, line: string) =>
  project([session], {
    subtitle: {
      ...subtitleEnvironment(),
      activity: { lines: new Map([[session.key, line]]), observerDigests: new Map() },
    },
  });

function subtitle(
  session: SidebarRecentSession,
  overrides: Partial<Parameters<SidebarSessionProjection["resolveSubtitle"]>[0]> = {},
) {
  return projection.resolveSubtitle({
    session,
    hasDisplay: false,
    sidebarLiveActivity: true,
    showPreview: true,
    narrationLine: undefined,
    ...overrides,
  });
}

describe("SidebarSessionProjection personal pins", () => {
  it("excludes collapsed and archived pins from selection order", () => {
    const pin = sessionRow("pin");
    const archived = sessionRow("archived", { archived: true });
    const pending = sessionRow("pending");
    const plain = sessionRow("plain");
    const zone = {
      entries: [pin, archived, pending].map((row) => ({ type: "session" as const, key: row.key })),
      sessionRows: new Map([pin, archived, pending].map((row) => [row.key, row])),
    };
    const visibility = {
      collapsedSessionSections: new Set<string>(),
      sessionDataContext: {
        sessions: {
          archiveVisibility: (key: string) =>
            key === "pending" ? ("pending" as const) : undefined,
        },
      },
    };
    expect(sidebarVisibleRowsInOrder(zone, [plain], visibility)).toEqual([pin, plain]);
    expect(
      sidebarVisibleRowsInOrder(zone, [plain], {
        ...visibility,
        collapsedSessionSections: new Set(["pinned"]),
      }),
    ).toEqual([plain]);
  });
  it("lists active pins only in Pinned and names the remaining sessions Other", () => {
    const rows = [
      sessionRow("agent:main:pinned"),
      sessionRow("agent:main:archived", { archived: true }),
      sessionRow("agent:main:plain"),
    ];
    const pinnedKeys = new Set(["agent:main:pinned", "agent:main:archived"]);
    for (const grouping of ["category", "none"] as const) {
      const { sections, visibleRows } = new SidebarSessionProjection().project(
        projectionInput(rows, { grouping, pinnedKeys }),
      );
      const ungrouped = sections.find((section) => section.id === "ungrouped")!;
      expect(ungrouped.rows.map((row) => row.key)).toEqual([
        "agent:main:archived",
        "agent:main:plain",
      ]);
      expect(ungrouped.renderHeader).toBe(true);
      expect(visibleRows.map((row) => row.key)).not.toContain("agent:main:pinned");
    }
    const { sections } = new SidebarSessionProjection().project(
      projectionInput(rows, { grouping: "none" }),
    );
    expect(sections.find((section) => section.id === "ungrouped")!.renderHeader).toBe(false);
  });
});

it("hides empty filtered native groups and preserves other section owners", () => {
  const rows = [sessionRow("matching", { category: "Matching" })];
  const input = {
    statusFilter: "active" as const,
    knownGroups: ["Matching", "Empty"],
    catalogIds: ["external"],
    collapsedSections: new Set(["category:Matching"]),
  };
  const filtered = project(rows, input);
  expect(filtered.sections.map(({ id }) => id)).toEqual(["category:Matching", "catalog:external"]);
  expect(filtered.sections[0]).toMatchObject({ totalRowCount: 1, visibleRowCount: 0 });
  const unfiltered = project(rows, { ...input, statusFilter: "all" });
  expect(unfiltered.sections.map(({ id }) => id)).toContain("category:Empty");
  expect(unfiltered.sections[0]).toMatchObject({ totalRowCount: 1, visibleRowCount: 0 });
  expect(sectionIds(rows, { ...input, emptyGroupsMode: "never" })).toContain("category:Empty");
});

it("keeps the native list and pager in place when a catalog arrives", () => {
  const rows = Array.from({ length: 20 }, (_, i) => sessionRow(`chat-${i}`));
  const before = project(rows, {}).sections[0]!;
  expect(before.renderHeader).toBe(false);
  const { sections } = project(rows, { catalogIds: ["external"] });
  expect(sections.map(({ id }) => id)).toEqual(["ungrouped", "catalog:external"]);
  expect(sections[0]).toMatchObject({
    renderHeader: false,
    visibleRowCount: before.visibleRowCount,
    totalRowCount: rows.length,
  });
});

it("keeps Other collapsible across catalog arrival and expansion", () => {
  const rows = [sessionRow("notes")];
  for (const catalogIds of [[], ["external"]]) {
    const options = { catalogIds, reserveOtherHeader: true };
    const closed = project(rows, { ...options, collapsedSections: new Set(["ungrouped"]) });
    expect(closed.sections[0]).toMatchObject({ renderHeader: true, visibleRowCount: 0 });
    expect(project(rows, options).sections[0]).toMatchObject({
      renderHeader: true,
      visibleRowCount: 1,
    });
  }
});

it("continues native Other on scroll only with grouping set to none", () => {
  const rows = Array.from({ length: 20 }, (_, index) => sessionRow(`row-${index}`));
  const alpha = rows.map((row) => ({ ...row, category: "Alpha" }));
  const continues = (sessions: SidebarRecentSession[], overrides: Partial<ProjectionInput>) =>
    project(sessions, overrides).sections.map(({ id, continuesOnScroll }) => [
      id,
      continuesOnScroll,
    ]);
  expect(continues(rows, { grouping: "none" })).toEqual([["ungrouped", true]]);
  expect(continues(rows, {})).toEqual([["ungrouped", false]]);
  expect(continues(alpha, { knownGroups: ["Alpha"] })).toEqual([["category:Alpha", false]]);
  expect(continues(rows, { grouping: "none", catalogIds: ["external"] })).toEqual([
    ["ungrouped", true],
    ["catalog:external", false],
  ]);
  expect(
    continues(alpha, { knownGroups: ["Alpha"], showEmptyOther: true, statusFilter: "all" }),
  ).toEqual([
    ["category:Alpha", false],
    ["ungrouped", false],
  ]);
});

it("retains off-page public chats when an Incognito checkout is on page one", () => {
  const publicRows = Array.from({ length: 30 }, (_, i) => sessionRow(`agent:main:public-${i}`));
  const privateRow = sessionRow("agent:main:private", { incognito: true, workSession: true });
  const saved = snapshotSections(project([privateRow, ...publicRows]).sections, new Set());
  expect(saved.sections[0]?.rows).toHaveLength(14);
  expect(saved.sections[0]?.totalRowCount).toBe(30);
  expect(JSON.stringify(saved)).not.toContain("private");
});

it("counts only public chats in a saved page with an off-page Incognito checkout", () => {
  const rows = Array.from({ length: 15 }, (_, i) => sessionRow(`agent:main:public-${i}`));
  const hidden = sessionRow("agent:main:private", { incognito: true, workSession: true });
  const { sections } = project([...rows, hidden]);
  expect(sections[0]?.totalRowCount).toBe(16);
  const saved = snapshotSections(sections, new Set());
  expect(saved.sections[0]?.totalRowCount).toBe(15);
  expect(JSON.stringify(saved)).not.toContain("private");
  expect(JSON.stringify(saved)).not.toContain("hiddenIncognitoCount");
});

it.each([false, true])(
  "keeps the page order when a hidden chat starts running (peer: %s)",
  (peer) => {
    const rows = [
      ...Array.from({ length: 15 }, (_, i) => sessionRow(`chat-${i}`)),
      sessionRow("running"),
      sessionRow("selected"),
    ];
    if (peer) {
      rows.push(sessionRow("peer", { category: "Team" }));
    }
    const route = markSidebarRoute("selected", "selected");
    const other = () =>
      project(rows, { route }).sections.find((section) => section.id === "ungrouped");
    const before = other();
    expect(before?.renderHeader).toBe(peer);
    expect(before?.rows.map((r) => r.key)).not.toContain("running");
    rows[15] = runningRow({ workSession: true });
    const after = other();
    expect(after?.rows.map((r) => r.key)).toEqual(before?.rows.map((r) => r.key));
    expect(after?.rows.at(-1)?.key).toBe("selected");
  },
);

it("retains unloaded group destinations until the session list establishes their contents", () => {
  const input = { knownGroups: ["Awaiting sessions"], statusFilter: "active" as const };
  expect(sectionIds([], { ...input, listLoaded: false })).toContain("category:Awaiting sessions");
  expect(sectionIds([], input)).not.toContain("category:Awaiting sessions");
});

it("renders a single selected owner's sessions inline instead of under a person header", () => {
  const owned = (key: string, id: string) =>
    sessionRow(key, {
      owner: { actor: { type: "human", id, identity: { type: "profile", id } } },
    });
  const headers = (rows: SidebarRecentSession[], overrides: Partial<ProjectionInput>) =>
    project(rows, { grouping: "person", selfOwnerId: "patrick", ...overrides })
      .sections.filter((section) => section.id.startsWith("person:"))
      .map((section) => [section.id, section.renderHeader, section.visibleRowCount]);

  expect(
    headers([owned("mine", "patrick")], {
      ownerFilter: "owner",
      collapsedSections: new Set(["person:profile:patrick"]),
    }),
  ).toEqual([["person:profile:patrick", false, 1]]);
  expect(
    headers([owned("mine", "patrick"), owned("theirs", "ada")], { ownerFilter: "involvingMe" }),
  ).toEqual([
    ["person:profile:patrick", true, 1],
    ["person:profile:ada", true, 1],
  ]);
  expect(headers([owned("mine", "patrick")], { ownerFilter: null })).toEqual([
    ["person:profile:patrick", true, 1],
  ]);
});

it("prunes only absent rows when the bounded registry exceeds its cap", () => {
  const original = Array.from({ length: 1_000 }, (_, index) => ({ key: `original-${index}` }));
  projection.observeRows([{ sessions: original }]);
  projection.observeRows([{ sessions: [{ key: "replacement" }, original[999]!] }]);
  expect(projection.createdOrder.size).toBe(1_000);
  expect(projection.createdOrder.has("original-0")).toBe(false);
  expect(projection.createdOrder.get("original-999")).toBe(999);
  expect(projection.createdOrder.get("replacement")).toBe(1_000);
});

it("promotes newly created sessions without losing the order of existing peers", () => {
  projection.observeRows([{ sessions: [{ key: "first" }, { key: "second" }] }]);
  expect(projection.promoteCreatedSession("newest")).toBe(true);
  expect(projection.promoteCreatedSession("newest")).toBe(false);
  expect([...projection.createdOrder]).toEqual([
    ["first", 1],
    ["second", 2],
    ["newest", 0],
  ]);
});

it("preserves Show more as background children change", () => {
  const parent = parentRow("first", "second");
  project([parent]);
  projection.children.toggle(parent.key);
  projection.children.showMore(parent.key);
  project([parentRow("second", "third")]);
  expect(projection.children.isFullyShown(parent.key)).toBe(true);
});

it("keeps explicit disclosure through the live handoff without restoring ambiguous old opens", () => {
  const rows = [
    sessionRow("expanded"),
    sessionRow("fully-shown"),
    sessionRow("collapsed"),
    sessionRow("old-open"),
  ];
  project([]);
  projection.children.toggle("expanded");
  projection.children.restore([
    { key: "expanded", childrenDisplayMode: projection.children.capture("expanded") },
    { key: "fully-shown", childrenDisplayMode: "expanded-fully" },
    { key: "collapsed", childrenDisplayMode: "collapsed-by-user" },
    { key: "old-open", childrenDisplayMode: "expanded" },
  ]);
  expect(projection.children.isExpanded("expanded")).toBe(true);
  expect(projection.children.isFullyShown("fully-shown")).toBe(true);
  expect(projection.children.isExpanded("old-open")).toBe(false);
  const liveConnection = {};
  project(rows, { connectionIdentity: liveConnection, listSource: {} });
  expect(projection.children.isExpanded("expanded")).toBe(true);
  expect(projection.children.isFullyShown("fully-shown")).toBe(true);
  expect(projection.children.capture("collapsed")).toBe("collapsed-by-user");
  expect(projection.children.isExpanded("old-open")).toBe(false);
  project(rows, { connectionIdentity: {} });
  expect(projection.children.isExpanded("expanded")).toBe(false);
  expect(projection.children.isFullyShown("fully-shown")).toBe(false);
  expect(projection.children.capture("collapsed")).toBeUndefined();
});

it("forgets expansion when a session disappears before returning", () => {
  const parent = sessionRow("parent");
  project([parent]);
  projection.children.toggle(parent.key);
  project([]);
  project([parent]);
  expect(projection.children.isExpanded(parent.key)).toBe(false);
});

it.each([
  ["run-id rotation", { activeRunIds: ["run-two"] }, undefined, "First activity"],
  ["ambient replacement", {}, "Second activity", "First activity"],
  ["operator-critical replacement", { agentStatusNote: "Blocked" }, undefined, "Blocked"],
] satisfies [string, Partial<SidebarRecentSession>, string | undefined, string][])(
  "holds subtitles through %s according to urgency",
  (_name, fields, nextLine, expected) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    narrate(runningRow(), "First activity");
    const next = runningRow(fields);
    clock.mockReturnValue(200);
    if (nextLine) {
      narrate(next, nextLine);
    } else {
      project([next]);
    }
    expect(subtitle(next).subtitle).toBe(expected);
    if (nextLine) {
      clock.mockReturnValue(2_500);
      narrate(next, nextLine);
      expect(subtitle(next).subtitle).toBe(nextLine);
    }
  },
);

it("keeps independent deadlines for unmounted runs and retires removed lines", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  const first = runningRow();
  const second = runningRow({ key: "second" });
  project([first, second]);
  const update = (a: string, b?: string) => {
    const lines = new Map([[first.key, a]]);
    if (b) {
      lines.set(second.key, b);
    }
    projection.refreshSubtitles({ lines, observerDigests: new Map() });
  };
  update("First");
  clock.mockReturnValue(500);
  update("Next", "Other");
  clock.mockReturnValue(900);
  update("Latest", "Updated");
  expect(projection.subtitleDeadline).toBe(2000);
  expect(subtitle(first).subtitle).toBe("First");
  clock.mockReturnValue(2000);
  update("Latest", "Updated");
  expect(subtitle(first).subtitle).toBe("Latest");
  expect(subtitle(second).subtitle).toBe("Other");
  expect(projection.subtitleDeadline).toBe(2500);
  project([first]);
  expect(projection.subtitleDeadline).toBe(Infinity);
  expect(subtitle(second).subtitle).toBeUndefined();
});

it("keeps the subtitle deadline when a running chat moves to another group", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  const activity = (line: string) => ({
    lines: new Map([["running", line]]),
    observerDigests: new Map(),
  });
  const alpha = runningRow({ key: "running", category: "Alpha" });
  project([alpha]);
  projection.refreshSubtitles(activity("First"));
  clock.mockReturnValue(500);
  projection.refreshSubtitles(activity("Next"));
  clock.mockReturnValue(900);
  const beta = runningRow({ key: "running", category: "Beta" });
  const { sections } = project([beta], {
    subtitle: { ...subtitleEnvironment(true), activity: activity("Next") },
  });
  expect(
    sections.filter(({ rows }) => rows.some(({ key }) => key === "running")).map(({ id }) => id),
  ).toEqual(["category:Beta"]);
  expect(subtitle(beta).subtitle).toBe("First");
  expect(projection.subtitleDeadline).toBe(2000);
  clock.mockReturnValue(1999);
  projection.refreshSubtitles(activity("Next"));
  expect(subtitle(beta).subtitle).toBe("First");
  clock.mockReturnValue(2000);
  projection.refreshSubtitles(activity("Next"));
  expect(subtitle(beta).subtitle).toBe("Next");
});

it("clears held narration when the user disables live activity", () => {
  const running = runningRow();
  narrate(running, "Running checks");

  project([running], { subtitle: subtitleEnvironment(false) });

  expect(subtitle(running, { sidebarLiveActivity: false })).toEqual({
    subtitle: undefined,
    narration: undefined,
  });
});

it("never leaks a held backing-work subtitle into a catalog display that omits one", () => {
  const running = runningRow({ workSession: true, subtitle: "~/Projects/openclaw" });
  project([running]);
  expect(subtitle(running, { hasDisplay: true })).toEqual({
    subtitle: undefined,
    narration: undefined,
  });
});

it("reveals late active ancestry once per navigation without changing other disclosure choices", () => {
  const treeProjection = new SidebarSessionProjection();
  const leaf = sessionRow("leaf");
  const middle = sessionRow("middle", { children: [leaf], childSessionKeys: [leaf.key] });
  const root = sessionRow("root", { children: [middle], childSessionKeys: [middle.key] });
  const runningChild = sessionRow("unrelated-running", { hasActiveRun: true });
  const unrelated = sessionRow("unrelated", {
    children: [runningChild],
    childSessionKeys: [runningChild.key],
  });
  treeProjection.children.restore(
    [root, middle, unrelated].map(({ key }) => ({
      key,
      childrenDisplayMode: "collapsed-by-user",
    })),
  );
  const projectTree = (
    rows: SidebarRecentSession[],
    selectedSessionKey: string | null = leaf.key,
  ) =>
    treeProjection.project(
      projectionInput(rows, {
        route: selectedSessionKey
          ? markSidebarRoute(selectedSessionKey, selectedSessionKey)
          : NO_SIDEBAR_ROUTE_SELECTION,
      }),
    );
  projectTree([sessionRow(root.key), unrelated]);
  expect(treeProjection.children.isExpanded(root.key)).toBe(false);
  projectTree([root, unrelated]);
  expect(treeProjection.children.isExpanded(root.key)).toBe(true);
  expect(treeProjection.children.isExpanded(middle.key)).toBe(true);
  expect(treeProjection.children.isExpanded(unrelated.key)).toBe(false);
  treeProjection.children.showMore(root.key);
  treeProjection.children.toggle(middle.key);
  projectTree([root, unrelated]);
  expect(treeProjection.children.isFullyShown(root.key)).toBe(true);
  expect(treeProjection.children.isExpanded(middle.key)).toBe(false);
  projectTree([
    {
      ...root,
      children: [{ ...middle, children: [], loadingChildren: true }],
    },
    unrelated,
  ]);
  projectTree([root, unrelated]);
  expect(treeProjection.children.isExpanded(middle.key)).toBe(false);
  projectTree([unrelated], null);
  projectTree([root, unrelated]);
  expect(treeProjection.children.isExpanded(middle.key)).toBe(true);
  expect(treeProjection.children.isExpanded(unrelated.key)).toBe(false);
});

it("keeps the selected descendant's root visible beyond the first sidebar page", () => {
  const treeProjection = new SidebarSessionProjection();
  const selected = sessionRow("selected");
  const ancestor = sessionRow("older-ancestor", {
    childSessionKeys: [selected.key],
    children: [selected],
  });
  const quietRoots = Array.from({ length: 30 }, (_, index) => sessionRow("quiet-" + index));
  const projected = treeProjection.project(
    projectionInput([...quietRoots, ancestor], {
      grouping: "none",
      route: markSidebarRoute(selected.key, selected.key),
    }),
  );
  expect(treeProjection.children.isExpanded(ancestor.key)).toBe(true);
  expect(projected.sections.flatMap(({ rows }) => rows.map(({ key }) => key))).toContain(
    ancestor.key,
  );
});
