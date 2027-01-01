import { expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { compareSessionRowsByUpdatedAt } from "../lib/sessions/navigation.ts";
import { runningRow } from "../test-helpers/app-sidebar-session-narration.ts";
import { projectSessionTree, SidebarSessionTree } from "./app-sidebar-session-tree.ts";
import {
  SIDEBAR_SESSION_NO_ATTENTION,
  type SidebarRecentSession,
} from "./app-sidebar-session-types.ts";
import { showsSessionActivity } from "./session-leading-indicator.ts";
import { summarizeTeamSessionSlots } from "./solid/session-presentation.tsx";

const homeKey = "agent:main:main";
const conversationKey = "agent:main:dashboard:conversation";
const workerKey = "agent:main:subagent:review";

function present(row: GatewaySessionRow, isChild = false): SidebarRecentSession {
  return {
    ...runningRow(row.key),
    label: row.label ?? row.key,
    isChild,
    hasActiveRun: row.hasActiveRun === true,
    backgroundProcessCount: row.backgroundProcessCount,
    yieldWaitReasons: row.yieldWaitReasons,
    subagentRunState: row.subagentRunState,
    unread: row.unread === true,
    isSideChat: row.createdSurface === "side-chat",
    status: row.status,
  };
}

function makeRow(key: string, fields: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return { key, kind: "direct", ...fields };
}

function project(
  roots: GatewaySessionRow[],
  rows = roots,
  compareSessions?: (a: GatewaySessionRow, b: GatewaySessionRow) => number,
) {
  return projectSessionTree({
    roots,
    rowsByKey: new Map(rows.map((row) => [row.key, row])),
    mainSessionKeys: new Set([homeKey]),
    loadingChildKeys: new Set<string>(),
    compareSessions,
    resolveAttention: () => SIDEBAR_SESSION_NO_ATTENTION,
    toSidebarSession: present,
  });
}

it("keeps side chats off the list and shows their activity on the main chat", () => {
  const sideChatKey = "agent:main:dashboard:side-chat";
  const main = makeRow(conversationKey, { childSessions: [sideChatKey] });
  const sideChat = makeRow(sideChatKey, {
    parentSessionKey: conversationKey,
    createdSurface: "side-chat",
    category: "Work",
    hasActiveRun: true,
    unread: true,
  });
  const tree = project([main, sideChat]);
  expect(tree.map((row) => row.key)).toEqual([conversationKey]);
  expect(tree[0]).toMatchObject({
    children: [],
    childSessionKeys: [],
    unreadChildCount: 1,
    runningChildCount: 1,
    subagentSummary: {
      unreadChildCount: 1,
      runningChildCount: 1,
      runningSideChatCount: 1,
      unreadHiddenRuns: [{ key: sideChatKey }],
    },
  });

  const moved = { ...sideChat, createdSurface: undefined, sidebarRoot: true };
  expect(project([main, moved]).map((row) => row.key)).toEqual([conversationKey, sideChatKey]);

  const shortcut = { ...sideChat, sidebarRoot: true };
  expect(project([shortcut]).map((row) => row.key)).toEqual([sideChatKey]);

  const archived = { ...sideChat, archived: true };
  expect(project([archived]).map((row) => row.key)).toEqual([sideChatKey]);
  const shownKeys = (rows: GatewaySessionRow[]) =>
    project(rows).flatMap((row) => [row.key].concat(row.children.map((child) => child.key)));
  const archivedMain = { ...main, archived: true };
  expect(shownKeys([archivedMain, { ...archived, archivedWithParent: true }])).toEqual([
    conversationKey,
  ]);
  expect(shownKeys([archivedMain, archived])).toContain(sideChatKey);
});

it("reattaches a persistent session through hidden runs and reveals its visible ancestor", () => {
  const parent = makeRow(homeKey, { childSessions: [workerKey] });
  const run = makeRow(workerKey, {
    spawnedBy: homeKey,
    childSessions: [conversationKey],
    hasActiveRun: true,
  });
  const child = makeRow(conversationKey, {
    parentSessionKey: workerKey,
    spawnedBy: workerKey,
    hasActiveRun: true,
    unread: true,
  });
  const rows = [parent, run, child];
  const tree = project(rows);
  expect(tree.map((row) => row.key)).toEqual([homeKey]);
  expect(tree[0]?.children.map((row) => row.key)).toEqual([conversationKey]);
  expect(tree[0]).toMatchObject({
    childSessionKeys: [conversationKey],
    runningChildCount: 2,
    unreadChildCount: 1,
    subagentSummary: { runningChildCount: 1, unreadChildCount: 0 },
  });
  expect(child.parentSessionKey).toBe(workerKey);

  expect(project([parent, child]).map((row) => row.key)).toEqual([homeKey, conversationKey]);
  for (const archivedKey of [workerKey, homeKey]) {
    const archivedRows = [
      { ...parent, archived: archivedKey === homeKey },
      { ...run, archived: archivedKey === workerKey },
      child,
    ];
    expect(project(archivedRows).map((row) => row.key)).toEqual([homeKey, conversationKey]);
  }

  const outer = makeRow("agent:main:outer", { childSessions: [homeKey] });
  const nestedParent = { ...parent, spawnedBy: outer.key };
  const nestedTree = project([outer, child], [outer, nestedParent, run, child]);
  expect(nestedTree.map((row) => row.key)).toEqual([outer.key]);
  expect(nestedTree[0]?.children[0]?.children.map((row) => row.key)).toEqual([conversationKey]);

  run.hasActiveRun = false;
  run.hasActiveSubagentRun = true;
  expect(project(rows)[0]).toMatchObject({
    runningChildCount: 1,
    subagentSummary: { runningChildCount: 0 },
  });

  delete run.spawnedBy;
  const listedTree = project(rows);
  expect(listedTree.map((row) => row.key)).toEqual([homeKey]);
  expect(listedTree[0]?.children.map((row) => row.key)).toEqual([conversationKey]);

  const fallback = project([run, child]);
  expect(fallback).toMatchObject([{ key: conversationKey, isChild: false }]);
  run.spawnedBy = workerKey;
  expect(project([run, child]).map((row) => row.key)).toEqual([conversationKey]);
});

it.each([
  { state: "historical", active: false, folds: 0 },
  { state: "paused", active: false, folds: 1 },
  { state: "active", active: true, folds: 1 },
] as const)(
  "a $state child with leftover processes shows its parent working: $folds",
  ({ state, active, folds }) => {
    const rows = [
      makeRow(homeKey),
      makeRow(workerKey, {
        spawnedBy: homeKey,
        hasActiveRun: active,
        subagentRunState: state,
        backgroundProcessCount: 2,
      }),
    ];
    expect(project(rows)[0]).toMatchObject({ runningChildCount: folds });
    expect(summarizeTeamSessionSlots([present(rows[1]!)], true).active).toBe(folds);
  },
);

it.each(["background-command", "children"] as const)(
  "signals a nested chat waiting for %s without counting another active run",
  (reason) => {
    const rows = [
      makeRow(homeKey),
      makeRow(conversationKey, {
        spawnedBy: homeKey,
        hasActiveRun: false,
        yieldWaitReasons: [reason],
      }),
    ];
    const root = project(rows)[0]!;
    expect(showsSessionActivity(root)).toBe(true);
    expect(root.runningChildCount).toBe(0);
  },
);

it("keeps the unloaded subagent cue when an ordinary child is waiting", () => {
  const rows = [
    makeRow(homeKey, { hasActiveSubagentRun: true }),
    makeRow(conversationKey, { spawnedBy: homeKey, yieldWaitReasons: ["background-command"] }),
  ];
  expect(project(rows)[0]?.subagentSummary?.runningChildCount).toBe(1);
});

it("counts background work once per descendant without marking its parent active", () => {
  const rows = [
    makeRow(homeKey),
    makeRow(workerKey, {
      spawnedBy: homeKey,
      subagentRunState: "paused",
      backgroundProcessCount: 2,
    }),
    makeRow(conversationKey, {
      spawnedBy: workerKey,
      hasActiveRun: true,
      backgroundProcessCount: 1,
    }),
  ];
  expect(project(rows)[0]).toMatchObject({
    hasActiveRun: false,
    runningChildCount: 2,
    subagentSummary: { runningChildCount: 1 },
  });
});

it.each([false, true])(
  "folds hidden grandchild work through a persistent child (loaded: %s)",
  (loaded) => {
    const parent = makeRow(homeKey, {
      hasActiveRun: true,
      status: "queued",
      childSessions: [conversationKey],
    });
    const child = makeRow(conversationKey, {
      spawnedBy: homeKey,
      backgroundProcessCount: 2,
      hasActiveSubagentRun: true,
      childSessions: [workerKey],
    });
    const worker = makeRow(workerKey, { spawnedBy: conversationKey, hasActiveRun: true });
    const [tree] = project([parent], [parent, child, ...(loaded ? [worker] : [])]);
    expect(tree).toMatchObject({
      hasActiveRun: true,
      runningChildCount: 1,
      subagentSummary: { runningChildCount: 1 },
      children: [{ subagentSummary: { runningChildCount: 1 } }],
    });
    expect(project([parent], [parent, { ...child, hasActiveSubagentRun: false }])[0]).toMatchObject(
      {
        subagentSummary: { runningChildCount: 0 },
      },
    );
  },
);

it("keeps independent conversations outside Home while a worker runs", () => {
  const home = makeRow(homeKey, { childSessions: [conversationKey, workerKey] });
  const conversation = makeRow(conversationKey, {
    createdVia: "operator",
    spawnDepth: 0,
    parentSessionKey: homeKey,
  });
  const worker = makeRow(workerKey, {
    parentSessionKey: homeKey,
    spawnedBy: homeKey,
    spawnDepth: 1,
    status: "running",
  });
  const tree = project([home, conversation, worker]);
  expect(tree.map((row) => row.key)).toEqual([homeKey, conversationKey]);
  expect(tree[0]?.children).toEqual([]);
  expect(tree[1]?.isChild).toBe(false);
  expect(conversation.parentSessionKey).toBe(homeKey);
});

it("promotes a child without rewriting origin or moving its own descendants", () => {
  const parent = makeRow("parent", { childSessions: [conversationKey] });
  const child = makeRow(conversationKey, {
    parentSessionKey: parent.key,
    spawnedBy: parent.key,
    sidebarRoot: true,
    childSessions: ["grandchild"],
  });
  const grandchild = makeRow("grandchild", { parentSessionKey: child.key });
  const tree = project([parent, child, grandchild]);
  expect(tree.map((row) => row.key)).toEqual([parent.key, child.key]);
  expect(tree[0]?.childSessionKeys).toEqual([]);
  expect(tree[1]?.children.map((row) => row.key)).toEqual([grandchild.key]);
  expect(child).toMatchObject({ parentSessionKey: parent.key, spawnedBy: parent.key });
});

it("sorts each parent's children, including run-folded ones, with the root comparator", () => {
  const rows = [
    makeRow(homeKey),
    makeRow(conversationKey, { spawnedBy: homeKey, updatedAt: 20 }),
    makeRow(workerKey, { spawnedBy: homeKey }),
    makeRow("folded", { spawnedBy: workerKey, updatedAt: 30 }),
  ];
  const childIds = (tree: SidebarRecentSession[]) => tree[0]?.children.map((row) => row.key);

  expect(childIds(project([rows[0]!], rows))).toEqual([conversationKey, "folded"]);
  expect(childIds(project([rows[0]!], rows, compareSessionRowsByUpdatedAt))).toEqual([
    "folded",
    conversationKey,
  ]);
});

it("does not let failed hidden runs hold their parent's unread count", () => {
  const parent = makeRow(conversationKey, { childSessions: [workerKey] });
  const unreadChildren = (status: GatewaySessionRow["status"]) =>
    project(
      [parent],
      [parent, makeRow(workerKey, { spawnedBy: conversationKey, status, unread: true })],
    )[0]?.subagentSummary?.unreadChildCount;

  expect(unreadChildren("done")).toBe(1);
  expect(unreadChildren("failed")).toBe(0);
  expect(unreadChildren("timeout")).toBe(0);
});

it.each([false, true])(
  "renders a root once when its parent loads from another branch (parent moved: %s)",
  (moved) => {
    const a = makeRow("agent:main:dashboard:a"),
      b = makeRow(
        "agent:main:dashboard:b",
        moved ? { sidebarParentKey: a.key } : { parentSessionKey: a.key },
      ),
      c = makeRow(
        conversationKey,
        moved ? { parentSessionKey: b.key } : { sidebarParentKey: b.key },
      );
    expect(project([a, c]).map((r) => r.key)).toEqual([a.key, c.key]);
    const tree = project([a, c], [a, b, c]);
    expect(tree[0]?.children[0]?.children.map((r) => r.key)).toEqual([c.key]);
    expect(tree.map((r) => r.key)).toEqual([a.key]);
  },
);

it("rebuilds a dirty root that is placed but not listed, such as an unlisted lineage root", () => {
  const parent = makeRow("agent:main:lineage-parent", { childSessions: [conversationKey] });
  const child = makeRow(conversationKey, { spawnedBy: parent.key });
  const params = (rows: GatewaySessionRow[]) => ({
    roots: [parent],
    rowsByKey: new Map(rows.map((row) => [row.key, row])),
    mainSessionKeys: new Set([homeKey]),
    loadingChildKeys: new Set<string>(),
    resolveAttention: () => SIDEBAR_SESSION_NO_ATTENTION,
    toSidebarSession: present,
  });
  const tree = new SidebarSessionTree();
  expect(tree.project(params([child]), [], undefined)[0]).toMatchObject({ runningChildCount: 0 });

  const running = { ...child, hasActiveRun: true, status: "running" as const };
  const change = {
    replaced: new Map([[running.key, running]]),
    removed: new Set<string>(),
    reordered: false,
  };
  const [root] = tree.project(params([running]), [], change);
  expect(root).toMatchObject({ key: parent.key, runningChildCount: 1 });
  expect(root?.children[0]).toMatchObject({ key: conversationKey, hasActiveRun: true });
});

it("keeps a row that is also a root candidate nested when its parent is rebuilt", () => {
  vi.useFakeTimers({ now: 1_797_958_248_000 });
  const parent = makeRow(homeKey, { childSessions: [workerKey] });
  const worker = makeRow(workerKey, { spawnedBy: homeKey, childSessions: [conversationKey] });
  const chat = makeRow(conversationKey, { parentSessionKey: workerKey, spawnedBy: workerKey });
  const params = (rows: GatewaySessionRow[]) => ({
    roots: [parent, chat],
    rowsByKey: new Map(rows.map((row) => [row.key, row])),
    mainSessionKeys: new Set([homeKey]),
    loadingChildKeys: new Set<string>(),
    resolveAttention: () => SIDEBAR_SESSION_NO_ATTENTION,
    toSidebarSession: present,
  });
  const tree = new SidebarSessionTree();
  tree.project(params([parent, worker, chat]), [], undefined);

  const done = { ...worker, status: "done" as const };
  const change = {
    replaced: new Map([[done.key, done]]),
    removed: new Set<string>(),
    reordered: false,
  };
  const rows = [parent, done, chat];
  const incremental = tree.project(params(rows), [], change);
  expect(incremental[0]?.children[0]).toMatchObject({ key: conversationKey, isChild: true });
  expect(incremental).toEqual(new SidebarSessionTree().project(params(rows), [], undefined));
  vi.useRealTimers();
});
