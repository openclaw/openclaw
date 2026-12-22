import { createComponent } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { ControlUiHost, ControlUiNavigationItem } from "../../../src/plugin-sdk/control-ui.js";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { resolveSessionNavigation } from "../lib/sessions/navigation.ts";
import type { ControlUiRegistration } from "../plugins/control-ui-capability.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { createActiveSessionPlacement } from "../test-helpers/session-placement.ts";
import { collectKnownSessionRows, fetchSessionLineage } from "./app-sidebar-child-session-data.ts";
import {
  markSidebarRoute,
  resolveSidebarRouteSelection,
  sidebarRouteOpensDraft,
} from "./app-sidebar-route-selection.ts";
import {
  buildReconciledSidebarZone,
  collectSidebarSessionRowsByKey,
  createSidebarSessionSelection,
  findSidebarSessionRow,
  resolveSidebarMainSessionKey,
} from "./app-sidebar-session-navigation-logic.ts";
import { projectSidebarSession } from "./app-sidebar-session-navigation.test-support.ts";
import { projectSessionTree } from "./app-sidebar-session-tree.ts";
import {
  SIDEBAR_SESSION_NO_ATTENTION,
  type SidebarRecentSession,
  type SidebarSessionAttention,
} from "./app-sidebar-session-types.ts";
import { createSidebarSessionRowsComparator } from "./sidebar-session-sort.ts";
import { TeamSessionSlots } from "./solid/session-presentation.tsx";

type TreeInputs = Parameters<typeof projectSessionTree>[0];
function projectTree(inputs: Pick<TreeInputs, "roots" | "rowsByKey"> & Partial<TreeInputs>) {
  return projectSessionTree({
    loadingChildKeys: new Set(),
    resolveAttention: () => SIDEBAR_SESSION_NO_ATTENTION,
    toSidebarSession: (row) => projectSidebarSession(row),
    ...inputs,
  });
}
function projectChild(row: GatewaySessionRow, isChild = false) {
  return { ...projectSidebarSession(row), isChild };
}
function attentionRequest(
  kind: "question" | "approval",
  id: string,
  preview: string,
  createdAtMs: number,
  count = 1,
) {
  return { kind, id, preview, count, createdAtMs };
}

it("clears the range anchor so the next Shift-click starts at the active session", () => {
  const rows = ["active", "middle", "last"].map((key) => projectSidebarSession({ key }));
  const publish = vi.fn();
  const route = markSidebarRoute("active", "active");
  const selection = createSidebarSessionSelection(
    () => rows,
    publish,
    () => route,
  );
  selection.toggle("middle");
  selection.extend("last");
  expect([...selection.selectedKeys]).toEqual(["middle", "last"]);
  selection.clear();
  expect(selection.selectedKeys.size).toBe(0);
  publish.mockClear();
  selection.clear();
  expect(publish).not.toHaveBeenCalled();
  selection.extend("last");
  expect([...selection.selectedKeys]).toEqual(["active", "middle", "last"]);
});

it("indexes held pin backing rows once while preserving route and source precedence", () => {
  const key = vi.fn(() => "agent:main:pin");
  const held: GatewaySessionRow = {
    get key() {
      return key();
    },
    kind: "direct",
    updatedAt: 1,
  };
  const duplicate = { key: "agent:main:pin", kind: "direct" as const, updatedAt: 2 };
  const placeholder = { ...duplicate, titlePending: true };
  const result: SessionsListResult = {
    ts: 1,
    path: "",
    count: 2,
    defaults: { modelProvider: null, model: null, contextTokens: null },
    sessions: [held, duplicate],
  };
  const input = {
    sessionKey: duplicate.key,
    navigationState: { visibleSessionRows: [placeholder], routeOnlyRow: placeholder },
    sessionResultsByAgent: { main: result },
    backingOnly: true,
  };
  expect(findSidebarSessionRow(input)).toBe(held);
  key.mockClear();
  expect(findSidebarSessionRow({ ...input, sessionKey: "agent:main:missing" })).toBeUndefined();
  expect(findSidebarSessionRow(input)).toBe(held);
  expect(key).not.toHaveBeenCalled();
  expect(findSidebarSessionRow({ ...input, backingOnly: false })).toBe(placeholder);
  expect(
    findSidebarSessionRow({
      ...input,
      sessionResultsByAgent: { main: { ...result, sessions: [duplicate] } },
    }),
  ).toBe(duplicate);
  expect(
    findSidebarSessionRow({
      ...input,
      navigationState: { ...input.navigationState, visibleSessionRows: [placeholder, duplicate] },
    }),
  ).toBe(duplicate);
});

it("does not collect an unrelated child graph for an archived tree root", () => {
  const links = vi.fn(() => ["agent:main:subagent:worker"]);
  const archived: GatewaySessionRow = {
    key: "agent:main:archived",
    kind: "direct",
    updatedAt: 1,
    archived: true,
  };
  const unrelated: GatewaySessionRow = {
    key: "agent:main:unrelated",
    kind: "direct",
    updatedAt: 1,
    get childSessions() {
      return links();
    },
  };
  const projected = projectTree({
    roots: [archived],
    rowsByKey: new Map([
      [archived.key, archived],
      [unrelated.key, unrelated],
    ]),
  });
  expect(projected[0]?.key).toBe(archived.key);
  expect(projected[0]?.children).toEqual([]);
  expect(projected[0]?.childSessionKeys).toEqual([]);
  expect(links).not.toHaveBeenCalled();
});

it("does not manufacture personal pins from plugin defaults", () => {
  const pluginNavigation = [
    { id: "boards", label: "Boards", page: { id: "boards" } },
    { id: "child", parent: "boards", label: "Child", page: { id: "child" } },
  ].map((value): ControlUiRegistration<ControlUiNavigationItem> => ({
    key: `example/${value.id}`,
    pluginId: "example",
    signal: new AbortController().signal,
    value,
    host: {} as ControlUiHost,
  }));
  const reconcile = (sidebarEntries: string[]) =>
    buildReconciledSidebarZone({
      sidebarEntries,
      pluginNavigation,
      pluginTabs: undefined,
      sessionRows: new Map(),
    });
  const initial = reconcile(["route:usage"]);
  expect(initial.sidebarEntries).toEqual(["route:usage"]);
  const pinned = ["plugin:example/child", ...initial.sidebarEntries];
  expect(reconcile(pinned).sidebarEntries).toEqual(pinned);
  expect(reconcile(pinned).entries[0]).toEqual({ type: "plugin", key: "example/child" });
});

it.each([
  ["global before hello", "global", undefined, "global"],
  ["global advertised without a roster", undefined, " GLOBAL ", "GLOBAL"],
  ["explicit per-sender scope", "per-sender", "global", "agent:ops:workspace"],
  ["per-agent key without a roster", undefined, "agent:other:legacy", "agent:ops:workspace"],
] as const)(
  "preserves the sidebar main destination for %s",
  (_name, scope, advertised, expected) => {
    expect(
      resolveSidebarMainSessionKey({
        agentId: "ops",
        agentsList: scope
          ? { defaultId: "main", mainKey: "workspace", scope, agents: [] }
          : undefined,
        hello: advertised
          ? {
              ...gatewayHelloForMethods([]),
              snapshot: {
                sessionDefaults: {
                  defaultAgentId: "main",
                  mainKey: "workspace",
                  mainSessionKey: advertised,
                },
              },
            }
          : null,
      }),
    ).toBe(expected);
  },
);

it.each([
  ["agent:main:dashboard:incognito-session", undefined, true],
  ["agent:main:subagent:incognito-child", undefined, true],
  ["agent:main:internal-session-effects:incognito-effect", undefined, true],
  ["agent:main:dashboard:ordinary", true, true],
  ["agent:main:dashboard:ordinary", undefined, false],
  ["agent:main:telegram:incognito-peer", undefined, false],
] as const)("preserves Incognito sidebar presentation for %s", (key, incognito, expected) => {
  expect(projectSidebarSession({ key, incognito }).incognito).toBe(expected);
});

function projectDraftOwnership(
  row: Pick<GatewaySessionRow, "createdActor" | "sharingRole" | "visibility">,
  selfUserId?: string,
): boolean | undefined {
  return projectSidebarSession(row, selfUserId).draftOwnedBySelf;
}

function sortSidebarRows(
  rows: GatewaySessionRow[],
  sortMode: "created" | "updated" | "people",
  createdOrder: ReadonlyMap<string, number>,
  owners?: SessionsListResult["owners"],
) {
  return rows.toSorted(
    createSidebarSessionRowsComparator(() => ({ sortMode, createdOrder, owners })),
  );
}

describe("sidebar session sort modes", () => {
  const row = (
    key: string,
    createdAt?: number,
    updatedAt = 1,
    ownerId?: string,
  ): GatewaySessionRow => ({
    key,
    kind: "direct",
    updatedAt,
    createdAt,
    createdActor: ownerId ? { type: "human", id: ownerId } : undefined,
    owner: ownerId ? { actor: { type: "human", id: ownerId } } : undefined,
  });

  it("sorts timestamped sessions newest-first ahead of legacy sessions", () => {
    const rows = [
      row("old-stamped", 100),
      row("legacy"),
      row("new-stamped", 200),
      row("invalid", Number.NaN),
    ];
    const observed = new Map(rows.map((entry, index) => [entry.key, index]));

    expect(sortSidebarRows(rows, "created", observed).map((entry) => entry.key)).toEqual([
      "new-stamped",
      "old-stamped",
      "legacy",
      "invalid",
    ]);
  });

  it("keeps owner ordering primary and creation time secondary in People mode", () => {
    const rows = [
      row("alex-old", 100, 1, "alex"),
      row("sam-new", 300, 1, "sam"),
      row("alex-new", 200, 1, "alex"),
    ];
    const observed = new Map(rows.map((entry, index) => [entry.key, index]));

    expect(
      sortSidebarRows(rows, "people", observed, [
        { type: "human", id: "alex", label: "Alex" },
        { type: "human", id: "sam", label: "Sam" },
      ]).map((entry) => entry.key),
    ).toEqual(["alex-new", "alex-old", "sam-new"]);
  });

  it("leaves Updated mode ordered by activity", () => {
    const rows = [row("created-new", 300, 100), row("updated-new", 100, 300)];
    const observed = new Map(rows.map((entry, index) => [entry.key, index]));

    expect(sortSidebarRows(rows, "updated", observed).map((entry) => entry.key)).toEqual([
      "updated-new",
      "created-new",
    ]);
  });

  it("orders Updated mode by activity, ignoring metadata writes and stored pins", () => {
    const rows = [
      { ...row("metadata-touched", 100, 900), lastActivityAt: 200, pinned: true, pinnedAt: 900 },
      { ...row("replied", 100, 500), lastActivityAt: 400, pinned: true, pinnedAt: 100 },
      { ...row("tied", 100, 700), lastActivityAt: 400, pinned: true, pinnedAt: 1_000 },
      { ...row("sent", 100, 600), lastActivityAt: 100, lastInteractionAt: 600 },
      { ...row("legacy", 100, 300), pinned: false, pinnedAt: 2_000 },
    ];
    const observed = new Map(rows.map((entry, index) => [entry.key, index]));

    expect(sortSidebarRows(rows, "updated", observed).map((entry) => entry.key)).toEqual([
      "sent",
      "replied",
      "tied",
      "legacy",
      "metadata-touched",
    ]);
  });

  it("keeps Updated activity ordering within each nested sibling boundary", () => {
    const parent = { ...row("parent", 100, 1), childSessions: ["older-child", "newer-child"] };
    const children = [
      {
        ...row("older-child", 100, 900),
        parentSessionKey: "parent",
        lastActivityAt: 200,
        pinnedAt: 999,
      },
      { ...row("newer-child", 100, 500), parentSessionKey: "parent", lastActivityAt: 400 },
    ];
    const tree = projectTree({
      roots: [parent],
      rowsByKey: new Map([parent, ...children].map((entry) => [entry.key, entry])),
      compareSessions: createSidebarSessionRowsComparator(() => ({
        sortMode: "updated",
        createdOrder: new Map(),
        owners: [],
      })),
    });
    expect(tree.map((entry) => entry.key)).toEqual(["parent"]);
    expect(tree[0]?.children.map((entry) => entry.key)).toEqual(["newer-child", "older-child"]);
  });

  it("keeps first-facet precedence and row label fallbacks across People projections", () => {
    const alex = row("alex", 100, 1, " alex ");
    const sam = row("sam", 100, 1, "sam");
    alex.owner!.actor.label = "Alex";
    sam.owner!.actor.label = "Sam";
    const rows = [sam, alex];
    const observed = new Map(rows.map((entry, index) => [entry.key, index]));
    const owners: NonNullable<SessionsListResult["owners"]> = [
      { type: "human", id: "alex", label: " " },
      { type: "human", id: "alex", label: "Zed" },
      { type: "human", id: "sam", label: "Sam" },
    ];
    expect(sortSidebarRows(rows, "people", observed, owners)).toEqual([alex, sam]);
    owners[0] = { type: "human", id: "alex", label: "Zed" };
    expect(sortSidebarRows(rows, "people", observed, owners)).toEqual([sam, alex]);
  });
});

describe("sidebar workspace identity", () => {
  it.each([
    {
      name: "managed worktree",
      row: { worktree: { id: "wt-1", branch: "feature/ui", repoRoot: "/repo" } },
      expected: "worktree",
    },
    {
      name: "managed worktree on a node",
      row: {
        worktree: { id: "wt-1", branch: "feature/ui", repoRoot: "/repo" },
        execNode: "build-node",
        execCwd: "/remote/task",
      },
      expected: "worktree",
    },
    {
      name: "repository checkout",
      row: { repository: { url: "https://github.com/example/project.git", branch: "feature/ui" } },
      expected: "checkout",
    },
  ] satisfies { name: string; row: Partial<GatewaySessionRow>; expected: string | undefined }[])(
    "labels $name only from recorded repository facts",
    ({ row, expected }) => {
      const projected = projectSidebarSession(row);
      expect(projected.workspaceKind).toBe(expected);
      if (expected) {
        expect(projected.workSession).toBe(true);
      }
    },
  );
});

describe("sidebar session live-run projection", () => {
  it("carries active cloud identity, machine facts, and disk pressure into the sidebar", () => {
    const projected = projectSidebarSession({
      placement: {
        state: "active",
        environmentId: "environment-disk",
        providerId: "machine0",
        profileId: "team",
        machine: { class: "medium", os: "linux", cpu: 4, memoryGb: 16 },
        generation: 1,
        activeOwnerEpoch: 2,
        workspaceBaseManifestRef: "manifest-disk",
        remoteWorkspaceDir: "/workspace/disk",
        workerBundleHash: "a".repeat(64),
        createdAtMs: 10,
        updatedAtMs: 20,
        stateChangedAtMs: 15,
        diskSpace: {
          status: "critical",
          availableBytes: 50,
          totalBytes: 1_000,
          observedAtMs: 25,
        },
      },
    });

    expect(projected).toMatchObject({
      placementState: "active",
      placementProviderId: "machine0",
      placementProfileId: "team",
      placementMachine: { class: "medium", os: "linux", cpu: 4, memoryGb: 16 },
      diskSpaceStatus: "critical",
    });
  });
});

describe("sidebar draft ownership presentation", () => {
  it("distinguishes an admin's own draft from another person's draft", () => {
    const ownDraft = {
      visibility: "draft" as const,
      sharingRole: "admin" as const,
      createdActor: { type: "human" as const, id: "admin" },
    };
    expect(projectDraftOwnership(ownDraft, "admin")).toBe(true);
    expect(projectDraftOwnership(ownDraft, "teammate")).toBe(false);
  });
});

describe("sidebar navigation lineage ownership", () => {
  const navigationParent: GatewaySessionRow = {
    key: "agent:main:dashboard:navigation-parent",
    kind: "direct",
    updatedAt: 1,
    childSessions: ["agent:main:dashboard:child"],
  };
  const controlParent: GatewaySessionRow = {
    key: "agent:main:main",
    kind: "direct",
    updatedAt: 2,
    childSessions: ["agent:main:dashboard:child"],
  };
  const child: GatewaySessionRow = {
    key: "agent:main:dashboard:child",
    kind: "direct",
    updatedAt: 3,
    parentSessionKey: navigationParent.key,
    spawnedBy: controlParent.key,
  };

  it.each([
    { name: "main alias", rootKey: "main", cachedKey: "agent:main:main" },
    {
      name: "case-preserving Matrix alias",
      rootKey: "Agent:Ops:Matrix:Channel:!Room:Example.Org",
      cachedKey: "agent:ops:matrix:channel:!Room:Example.Org",
    },
  ])(
    "keeps the canonical root authoritative over an $name cached child key",
    async ({ rootKey, cachedKey }) => {
      const row = (key: string, status: "available" | "offline"): GatewaySessionRow => ({
        ...child,
        key,
        placement: createActiveSessionPlacement({ runner: { kind: "device", status } }),
      });
      const canonical = {
        ...row(rootKey, "offline"),
        parentSessionKey: undefined,
        spawnedBy: undefined,
      };
      const cached = row(cachedKey, "available");
      const hidden = row("agent:main:subagent:hidden", "available");

      const known = collectKnownSessionRows([canonical], {
        [navigationParent.key]: [cached, hidden],
      });

      expect(known.get(canonical.key)).toBe(canonical);
      expect(known.get(hidden.key)).toBe(hidden);
      expect(known).toHaveLength(2);
      const request = vi.fn();
      const lineage = await fetchSessionLineage({
        captureReconcile: () => vi.fn(),
        sessions: { describe: request },
        client: createTestGatewayClient(request),
        sessionKey: cached.key,
        knownRows: () => known,
        isCurrent: () => true,
      });
      expect(lineage?.topmostRow).toBe(canonical);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("keeps case-sensitive Matrix and Signal session identifiers distinct", () => {
    const keys = [
      "agent:ops:matrix:channel:!Room:Example.Org",
      "agent:ops:matrix:channel:!room:example.org",
      "agent:ops:signal:group:AbC123=",
      "agent:ops:signal:group:abc123=",
    ];
    const rows = keys.map((key) => ({ ...child, key }));

    expect([...collectKnownSessionRows(rows, {}).keys()]).toEqual(keys);
  });

  it("keeps exact-key insertion order while newer rows replace cached child values", () => {
    const parent: GatewaySessionRow = {
      key: "agent:main:parent",
      kind: "direct",
      updatedAt: 1,
    };
    const first: GatewaySessionRow = {
      key: "agent:main:child",
      kind: "direct",
      spawnedBy: parent.key,
      label: "Old child",
    };
    const caseVariant = { ...first, key: "agent:main:Child", label: "Distinct child" };
    const sibling = { ...first, key: "agent:main:sibling", label: "Sibling" };
    const current = { ...first, label: "Current child", hasActiveRun: true };
    const rowsByKey = collectSidebarSessionRowsByKey({
      rows: [parent, current],
      childRowsByParent: {
        firstCache: [first, caseVariant],
        secondCache: [{ ...first, label: "Later cached child" }, sibling],
      },
    });
    const [tree] = projectTree({
      roots: [parent],
      rowsByKey,
      toSidebarSession: projectChild,
    });

    expect(tree?.children.map((row) => [row.key, row.label, row.hasActiveRun])).toEqual([
      [first.key, "Current child", true],
      [caseVariant.key, "Distinct child", false],
      [sibling.key, "Sibling", false],
    ]);
    expect(tree?.runningChildCount).toBe(1);
  });

  it("keeps a categorized dashboard child under its visible navigation parent", () => {
    const categorized = { ...child, category: "Research" };
    const rows = [categorized, navigationParent];
    const projected = projectTree({
      grouping: "none",
      roots: rows,
      rowsByKey: collectSidebarSessionRowsByKey({ rows, childRowsByParent: {} }),
    });

    expect(projected.map((row) => row.key)).toEqual([navigationParent.key]);
    expect(projected[0]?.children.map((row) => row.key)).toEqual([categorized.key]);
  });

  it("excludes archived subagents from normalized live runs", () => {
    const childRow = {
      ...child,
      status: "running",
      hasActiveRun: true,
      hasActiveSubagentRun: true,
      archived: true,
    } as const;
    const projected = projectTree({
      roots: [navigationParent],
      rowsByKey: collectSidebarSessionRowsByKey({
        rows: [navigationParent, childRow],
        childRowsByParent: {},
      }),
      toSidebarSession: projectChild,
    });

    expect(projected[0]).toMatchObject({ runningChildCount: 0 });
  });

  it("preserves transitive summaries with unloaded before children", () => {
    const attention: Record<string, SidebarSessionAttention> = {
      missing: {
        kind: "approval",
        requests: [attentionRequest("approval", "missing", "Approve?", 1)],
      },
      first: {
        kind: "question",
        requests: [attentionRequest("question", "first", "Continue?", 2)],
      },
      second: {
        kind: "approval",
        requests: [attentionRequest("approval", "second", "Approve?", 3)],
      },
    };
    const conflicts: Record<string, number> = {
      root: 1,
      first: 4_503_599_627_370_496,
      second: 0.5,
    };
    const root = {
      key: "root",
      kind: "direct",
      childSessions: ["first", "second", "missing"],
    } satisfies GatewaySessionRow;
    const rows: GatewaySessionRow[] = [
      root,
      { key: "first", kind: "direct", status: "failed", childSessions: ["grandchild"] },
      { key: "second", kind: "direct", status: "timeout" },
      { key: "grandchild", kind: "direct", status: "running", hasActiveRun: true },
    ];
    const trees = projectTree({
      roots: [root],
      rowsByKey: collectSidebarSessionRowsByKey({ rows, childRowsByParent: {} }),
      resolveAttention: ({ key }) =>
        key === "missing" ? attention.missing! : SIDEBAR_SESSION_NO_ATTENTION,
      toSidebarSession: (row, isChild) => ({
        ...projectChild(row, isChild),
        attention: attention[row.key] ?? SIDEBAR_SESSION_NO_ATTENTION,
        workspaceConflictCount: conflicts[row.key],
      }),
    });
    expect(trees[0]).toMatchObject({
      attention: { kind: "approval" },
      runningChildCount: 1,
      workspaceConflictCount: 4_503_599_627_370_497,
    });
    expect(trees[0]?.childSessionKeys).toStrictEqual(["first", "second", "missing"]);
    expect(trees[0]?.children.map((row) => [row.key, row.runningChildCount])).toStrictEqual([
      ["first", 1],
      ["second", 0],
    ]);
  });

  it("counts repeated requests once across depths while expanded rows keep their own attention", () => {
    const shared = attentionRequest("approval", "shared", "Review deployment", 1);
    const question = attentionRequest("question", "question", "Choose a region", 2, 2);
    const later = attentionRequest("approval", "later", "Confirm rollout", 3);
    const root = {
      key: "root",
      kind: "direct",
      childSessions: ["child"],
    } satisfies GatewaySessionRow;
    const rows: GatewaySessionRow[] = [
      root,
      {
        key: "child",
        kind: "direct",
        status: "queued",
        hasActiveRun: true,
        childSessions: ["grandchild"],
      },
      { key: "grandchild", kind: "direct", status: "failed" },
    ];
    const attention: Record<string, SidebarSessionAttention> = {
      root: { kind: "approval", requests: [shared] },
      child: { kind: "question", requests: [question] },
      grandchild: { kind: "approval", requests: [shared, later] },
    };
    const [tree] = projectTree({
      roots: [root],
      rowsByKey: new Map(rows.map((row) => [row.key, row])),
      toSidebarSession: (row, isChild) => ({
        ...projectChild(row, isChild),
        attention: attention[row.key]!,
      }),
    });
    expect(tree).toMatchObject({
      ownAttention: attention.root,
      runningChildCount: 1,
      queuedChildCount: 1,
      attention: { kind: "approval", requests: [shared, question, later] },
    });
    const container = document.createElement("div");
    for (const [row, includeChildren, label] of [
      [tree!, true, "2 requests need approval\nReview deployment\n+1 more"],
      [tree!, false, "Waiting for approval\nReview deployment"],
      [tree!.children[0]!, false, "2 questions need your answer\nChoose a region\n+1 more"],
    ] as const) {
      const view = mountSolid(
        () =>
          createComponent(TeamSessionSlots, {
            rows: [row],
            includeChildren,
            childCount: row.childSessionKeys.length,
          }),
        { container },
      );
      expect(container.querySelector("[data-session-attention]")?.getAttribute("aria-label")).toBe(
        label,
      );
      view.unmount();
    }
  });

  it("walks a directly opened child through its navigation parent, not its controller", async () => {
    const knownRows = new Map(
      [navigationParent, controlParent, child].map((row) => [row.key, row]),
    );
    const lineage = await fetchSessionLineage({
      captureReconcile: () => vi.fn(),
      sessions: { describe: vi.fn() },
      client: {} as Parameters<typeof fetchSessionLineage>[0]["client"],
      sessionKey: child.key,
      knownRows: () => knownRows,
      isCurrent: () => true,
    });

    expect(lineage).toMatchObject({
      rowsByParent: { [navigationParent.key]: [child] },
      topmostRow: navigationParent,
      lookupFailure: undefined,
    });
  });

  it("falls back to the control owner when persisted navigation lineage is blank", async () => {
    const childWithBlankParent = { ...child, parentSessionKey: "  \t  " };
    const projected = projectTree({
      roots: [controlParent],
      rowsByKey: collectSidebarSessionRowsByKey({
        rows: [controlParent, childWithBlankParent],
        childRowsByParent: {},
      }),
      toSidebarSession: (row, isChild) =>
        ({
          key: row.key,
          isChild,
          attention: { kind: "none" },
          runningChildCount: 0,
        }) as SidebarRecentSession,
    });

    expect(projected[0]?.children.map((row) => row.key)).toEqual([child.key]);

    const lineage = await fetchSessionLineage({
      captureReconcile: () => vi.fn(),
      sessions: { describe: vi.fn() },
      client: {} as Parameters<typeof fetchSessionLineage>[0]["client"],
      sessionKey: child.key,
      knownRows: () => new Map([controlParent, childWithBlankParent].map((row) => [row.key, row])),
      isCurrent: () => true,
    });

    expect(lineage).toMatchObject({
      rowsByParent: { [controlParent.key]: [childWithBlankParent] },
      topmostRow: controlParent,
      lookupFailure: undefined,
    });
  });
});

it("keeps prepared worktree metadata before canonical metadata arrives", () => {
  expect(projectSidebarSession({}, undefined, { preparedWorkSession: true }).workSession).toBe(
    true,
  );
});

it("hides a main-session alias draft only while viewing that conversation", () => {
  const defaults = { agentsList: { mainKey: "main" }, assistantAgentId: "main" };
  const draftOpen = (rows: GatewaySessionRow[], currentSessionKey: string, highlight = true) =>
    sidebarRouteOpensDraft(
      resolveSidebarRouteSelection({
        currentSessionKey,
        highlight,
        visibleSessionRows: rows,
        defaults,
        sessionsAgentId: null,
      }),
      { key: "main" },
      defaults,
      null,
    );
  const alias: GatewaySessionRow = { key: "main", kind: "direct" };
  expect(
    projectSidebarSession({ key: "main" }, undefined, { hasComposerDraft: true }),
  ).toMatchObject({ hasComposerDraft: true });
  expect(draftOpen([alias], "agent:main:main")).toBe(true);
  expect(draftOpen([alias], "agent:main:other")).toBe(false);
  expect(draftOpen([alias], "agent:main:main", false)).toBe(false);
  // Both forms listed: the alias still hides its draft while the full key is open.
  expect(draftOpen([alias, { key: "agent:main:main", kind: "direct" }], "agent:main:main")).toBe(
    true,
  );
});

it("marks the row navigation selects when an alias precedes the exact key", () => {
  const defaults = { agentsList: { mainKey: "main" }, assistantAgentId: "main" };
  const rows: GatewaySessionRow[] = [
    { key: "main", kind: "direct" },
    { key: "agent:main:main", kind: "direct" },
  ];
  const selection = (currentSessionKey: string) =>
    resolveSidebarRouteSelection({
      currentSessionKey,
      highlight: true,
      visibleSessionRows: rows,
      defaults,
      sessionsAgentId: null,
    }).activeKey;
  const navigation = (sessionKey: string) =>
    resolveSessionNavigation({
      ...defaults,
      result: { sessions: rows } as SessionsListResult,
      sessionKey,
      resultAgentId: null,
    });
  for (const key of ["agent:main:main", "main"]) {
    expect(selection(key)).toBe(key);
    expect(navigation(key).activeRowKey).toBe(key);
    expect(navigation(key).selectedSession?.key).toBe(key);
  }
});

it("does not mark another agent's global row for a global route", () => {
  const selection = (sessionsAgentId: string) =>
    resolveSidebarRouteSelection({
      currentSessionKey: "global",
      highlight: true,
      visibleSessionRows: [{ key: "global", kind: "global", agentId: "work" }],
      defaults: { assistantAgentId: "main" },
      sessionsAgentId,
    }).activeKey;
  expect(selection("work")).toBeNull();
});
