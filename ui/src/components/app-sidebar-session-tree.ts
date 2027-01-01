import type { GatewaySessionRow } from "../api/types.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import {
  isSubagentSessionKey,
  normalizeDefaultMainSessionAliasForUi,
  parseAgentSessionKey,
} from "../lib/sessions/session-key.ts";
import {
  collectSidebarSessionChildKeys,
  isAcknowledgeableHiddenRun,
  resolveSidebarSessionParentKey,
} from "./app-sidebar-session-parent.ts";
import {
  childShowsParentWorking,
  SIDEBAR_SESSION_NO_ATTENTION,
  summarizeSidebarSessionAttention,
  type SidebarRecentSession,
  type SidebarSessionAttention,
} from "./app-sidebar-session-types.ts";

function foldsIntoParent(
  row: GatewaySessionRow | undefined,
  rowsByKey?: ReadonlyMap<string, GatewaySessionRow>,
) {
  return Boolean(
    row &&
    (isSubagentSessionKey(row.key) ||
      (row.createdSurface === "side-chat" &&
        !row.sidebarRoot &&
        (row.archived !== true ||
          (row.archivedWithParent && rowsByKey?.get(row.parentSessionKey ?? "")?.archived)))),
  );
}

function summarizeChildren(
  children: readonly SidebarRecentSession[],
  unloadedAttention: readonly SidebarSessionAttention[],
  onlySubagents = false,
) {
  const childAttention: SidebarSessionAttention[] = [];
  let unreadChildCount = 0;
  let runningChildCount = 0;
  let runningSideChatCount = 0;
  let queuedChildCount = 0;
  let workspaceConflictCount = 0;
  const unreadHiddenRuns: SidebarRecentSession[] = [];
  for (const child of children) {
    if (onlySubagents && !child.isSideChat && !isSubagentSessionKey(child.key)) {
      runningChildCount += child.subagentSummary?.runningChildCount ?? 0;
      queuedChildCount += child.subagentSummary?.queuedChildCount ?? 0;
      continue;
    }
    const descendants = onlySubagents ? child.subagentSummary : child;
    const attention = onlySubagents
      ? summarizeSidebarSessionAttention([
          child.ownAttention ?? child.attention,
          child.subagentSummary?.attention ?? SIDEBAR_SESSION_NO_ATTENTION,
        ])
      : child.attention;
    childAttention.push(attention);
    unreadChildCount +=
      Number(
        onlySubagents && !child.isSideChat ? isAcknowledgeableHiddenRun(child) : child.unread,
      ) + (descendants?.unreadChildCount ?? 0);
    const visuallyActive = child.isRunVisuallyActive ?? child.hasActiveRun;
    runningChildCount +=
      Number(childShowsParentWorking(child)) + (descendants?.runningChildCount ?? 0);
    runningSideChatCount += Number(child.isSideChat && childShowsParentWorking(child));
    queuedChildCount +=
      Number(visuallyActive && child.status === "queued") + (descendants?.queuedChildCount ?? 0);
    workspaceConflictCount += onlySubagents
      ? (child.ownWorkspaceConflictCount ?? 0) + (descendants?.workspaceConflictCount ?? 0)
      : (child.workspaceConflictCount ?? 0);
    if (onlySubagents) {
      if (child.isSideChat ? child.unread : isAcknowledgeableHiddenRun(child)) {
        unreadHiddenRuns.push(child);
      }
      unreadHiddenRuns.push(...(descendants?.unreadHiddenRuns ?? []));
    }
  }
  return {
    attention: summarizeSidebarSessionAttention(
      [...childAttention, ...unloadedAttention].filter((attention) => attention.kind !== "error"),
    ),
    unreadChildCount,
    runningChildCount,
    queuedChildCount,
    workspaceConflictCount,
    ...(onlySubagents ? { unreadHiddenRuns, runningSideChatCount } : {}),
  };
}

export function isIndependentSessionRoot(
  row: GatewaySessionRow | undefined,
  grouping: SidebarSessionsGrouping,
  previewRoot?: (row: GatewaySessionRow) => boolean,
) {
  return (
    row &&
    !foldsIntoParent(row) &&
    ((grouping === "category" && row.category?.trim()) ||
      ((grouping === "category" || grouping === "none") && previewRoot?.(row)))
  );
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]) {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

/** What a reused rows structure changed since the last read; undefined after a full pass. */
export type SidebarRowsChange = {
  /** New rows by key, swapped in place. */
  replaced: ReadonlyMap<string, GatewaySessionRow>;
  /** Keys of removed childless roots. */
  removed: ReadonlySet<string>;
  /** Whether a root moved or was removed, so root order changed. */
  reordered: boolean;
};

type SessionTreeParams = {
  roots: readonly GatewaySessionRow[];
  grouping?: SidebarSessionsGrouping;
  previewRoot?: (row: GatewaySessionRow) => boolean;
  pendingLineage?: ReadonlySet<string>;
  mainSessionKeys?: ReadonlySet<string>;
  rowsByKey: ReadonlyMap<string, GatewaySessionRow>;
  childKeysByParent?: ReadonlyMap<string, readonly string[]>;
  loadingChildKeys: ReadonlySet<string>;
  isChildSessionVisible?: (parentKey: string, childKey: string, row?: GatewaySessionRow) => boolean;
  compareSessions?: (a: GatewaySessionRow, b: GatewaySessionRow) => number;
  resolveAttention: (row: Pick<GatewaySessionRow, "key" | "agentId">) => SidebarSessionAttention;
  toSidebarSession: (row: GatewaySessionRow, isChild?: boolean) => SidebarRecentSession;
};

/**
 * One tree pass: every node it built by key, the key of the node that built each one (null
 * for a root), the source row of every node, and the rows built more than once.
 */
type SessionTreePass = {
  nodes: Map<string, SidebarRecentSession>;
  parents: Map<string, string | null>;
  sources: WeakMap<SidebarRecentSession, GatewaySessionRow>;
  repeated: Set<string>;
  nested: Set<string>;
  /** Keys of the projected roots, the tree's top level. */
  rootKeys: Set<string>;
};

/**
 * Tree nodes keyed by their own projected row. That row is memoized on every input of its
 * own presentation, so on a full pass a node is reused when it and every input of its
 * subtree summary are unchanged.
 */
type SessionNodeCache = WeakMap<
  SidebarRecentSession,
  { inputs: readonly unknown[]; node: SidebarRecentSession }
>;

function createSessionTreeBuilder(
  params: SessionTreeParams,
  pass: SessionTreePass,
  nodes?: SessionNodeCache,
  /** A node to keep instead of building its row, for rows unchanged since the last pass. */
  kept?: (key: string) => SidebarRecentSession | undefined,
) {
  const {
    grouping = "category",
    mainSessionKeys = new Set<string>(),
    rowsByKey,
    loadingChildKeys,
    compareSessions,
    resolveAttention,
    toSidebarSession,
  } = params;
  let childKeysByParent = params.childKeysByParent;
  const build = (
    row: GatewaySessionRow,
    isChild: boolean,
    ancestors: Set<string>,
    parentKey: string | null,
  ): SidebarRecentSession => {
    if (pass.parents.has(row.key) && pass.parents.get(row.key) !== parentKey) {
      pass.repeated.add(row.key);
    }
    pass.parents.set(row.key, parentKey);
    const childSessionKeys =
      row.archived === true
        ? []
        : (
            (childKeysByParent ??= collectSidebarSessionChildKeys(rowsByKey, mainSessionKeys)).get(
              normalizeDefaultMainSessionAliasForUi(row.key),
            ) ?? []
          ).filter(
            (key) =>
              !isIndependentSessionRoot(rowsByKey.get(key), grouping, params.previewRoot) &&
              (params.isChildSessionVisible?.(row.key, key, rowsByKey.get(key)) ?? true),
          );
    const ownsAncestor = !ancestors.has(row.key);
    ancestors.add(row.key);
    const navigationChildKeys: string[] = [];
    const childLoadParentKeys = new Set<string>([row.key]);
    const descendants = childSessionKeys.flatMap((key) => {
      const child = rowsByKey.get(key);
      const folded = isSubagentSessionKey(key) || foldsIntoParent(child);
      const projectedChild =
        child && !ancestors.has(key)
          ? (kept?.(key) ?? build(child, true, ancestors, row.key))
          : null;
      navigationChildKeys.push(...(folded ? (projectedChild?.childSessionKeys ?? []) : [key]));
      if (folded) {
        for (const loadParentKey of projectedChild?.childLoadParentKeys ?? []) {
          childLoadParentKeys.add(loadParentKey);
        }
      }
      return projectedChild ? [projectedChild] : [];
    });
    const foldedChildren = descendants.flatMap((child) =>
      child.isSideChat || isSubagentSessionKey(child.key) ? child.children : [child],
    );
    const children = compareSessions
      ? foldedChildren.toSorted((a, b) =>
          compareSessions(pass.sources.get(a)!, pass.sources.get(b)!),
        )
      : foldedChildren;
    children.forEach((child) => pass.nested.add(child.key));
    if (ownsAncestor) {
      ancestors.delete(row.key);
    }
    const projected = toSidebarSession(row, isChild);
    const unloadedChildKeys = childSessionKeys.filter((key) => !rowsByKey.has(key));
    const unloadedAttention = unloadedChildKeys.map((key) => ({
      key,
      attention: resolveAttention({
        key,
        agentId: parseAgentSessionKey(key)?.agentId ?? projected.agentId,
      }),
    }));
    const loadingChildren = [...childLoadParentKeys].some((key) => loadingChildKeys.has(key));
    const inputs = nodes
      ? [
          row,
          loadingChildren,
          childSessionKeys.length,
          ...childSessionKeys,
          descendants.length,
          ...descendants,
          ...children,
          ...unloadedAttention.map((entry) => entry.attention),
        ]
      : [];
    const reused = nodes?.get(projected);
    if (reused && sameInputs(reused.inputs, inputs)) {
      pass.sources.set(reused.node, row);
      pass.nodes.set(row.key, reused.node);
      return reused.node;
    }
    const summary = summarizeChildren(
      descendants,
      unloadedAttention.map((entry) => entry.attention),
    );
    const subagentSummary = summarizeChildren(
      descendants,
      unloadedAttention
        .filter((entry) => isSubagentSessionKey(entry.key))
        .map((entry) => entry.attention),
      true,
    );
    const attention = summarizeSidebarSessionAttention([projected.attention, summary.attention]);
    const workspaceConflictCount = Math.min(
      Number.MAX_SAFE_INTEGER,
      (projected.workspaceConflictCount ?? 0) + summary.workspaceConflictCount,
    );
    const hasUnloadedDescendantRun =
      row.archived !== true && !projected.hasActiveRun && row.hasActiveSubagentRun;
    subagentSummary.runningChildCount = Math.max(
      subagentSummary.runningChildCount,
      hasUnloadedDescendantRun && summary.runningChildCount === 0 ? 1 : 0,
    );
    const session: SidebarRecentSession = {
      ...projected,
      ...summary,
      ownAttention: projected.attention,
      ownWorkspaceConflictCount: projected.workspaceConflictCount,
      subagentSummary,
      attention: attention === projected.attention ? { ...attention } : attention,
      childSessionKeys: navigationChildKeys,
      childLoadParentKeys: childSessionKeys.length > 0 ? [...childLoadParentKeys] : [],
      children,
      loadingChildren,
      hasRunningDescendant: descendants.some(
        (child) =>
          child.hasRunningDescendant ||
          (child.status !== "queued" && childShowsParentWorking(child)),
      ),
      workspaceConflictCount: workspaceConflictCount || undefined,
      runningChildCount: Math.max(summary.runningChildCount, hasUnloadedDescendantRun ? 1 : 0),
    };
    pass.sources.set(session, row);
    pass.nodes.set(row.key, session);
    nodes?.set(projected, { inputs, node: session });
    return session;
  };
  return build;
}

function emptyPass(): SessionTreePass {
  return {
    nodes: new Map(),
    parents: new Map(),
    sources: new WeakMap(),
    repeated: new Set(),
    nested: new Set(),
    rootKeys: new Set(),
  };
}

/** The roots a tree pass builds, in order: neither subagents nor rows nested under a root. */
function projectedRootRows(params: SessionTreeParams) {
  const { roots, grouping = "category", mainSessionKeys = new Set<string>() } = params;
  const rootKeys = new Set(roots.filter((row) => row.archived !== true).map((row) => row.key));
  return roots.filter((row) => {
    if (foldsIntoParent(row, params.rowsByKey)) {
      return false;
    }
    if (isIndependentSessionRoot(row, grouping, params.previewRoot)) {
      return true;
    }
    if (params.pendingLineage?.has(row.key)) {
      return false;
    }
    const parentKey = resolveSidebarSessionParentKey(row, mainSessionKeys);
    return !(parentKey && rootKeys.has(parentKey) && !isSubagentSessionKey(parentKey));
  });
}

function projectFullTree(
  params: SessionTreeParams,
  pass: SessionTreePass,
  nodes?: SessionNodeCache,
) {
  const build = createSessionTreeBuilder(params, pass, nodes);
  const roots = projectedRootRows(params)
    .map((row) => build(row, false, new Set(), null))
    .filter((row) => !pass.nested.has(row.key));
  roots.forEach((row) => pass.rootKeys.add(row.key));
  return roots;
}

export function projectSessionTree(params: SessionTreeParams): SidebarRecentSession[] {
  return projectFullTree(params, emptyPass());
}

/**
 * The sidebar session tree of one rows owner. A full pass runs when a global input changes
 * (`inputs`) or the structure rebuilt; otherwise only the replaced rows and their ancestors
 * are built again, every other node is kept, and removed roots leave. Lifetime: one per
 * sidebar element, holding the last pass.
 */
export class SidebarSessionTree {
  #inputs: readonly unknown[] = [];
  #pass: SessionTreePass | undefined;
  #roots: SidebarRecentSession[] = [];
  #nodes: SessionNodeCache = new WeakMap();

  /** Whether the last pass placed `key` in the tree. Subagent rows fold into their parent. */
  has(key: string) {
    return !isSubagentSessionKey(key) && Boolean(this.#pass?.nodes.has(key));
  }

  project(
    params: SessionTreeParams,
    inputs: readonly unknown[],
    change: SidebarRowsChange | undefined,
  ): SidebarRecentSession[] {
    const last = this.#pass;
    if (!last || !change || !sameInputs(inputs, this.#inputs)) {
      const pass = emptyPass();
      this.#roots = projectFullTree(params, pass, this.#nodes);
      this.#pass = pass;
      this.#inputs = inputs;
      return this.#roots;
    }
    const dirty = new Set<string>();
    for (const key of change.replaced.keys()) {
      for (
        let current: string | null | undefined = last.nodes.has(key) ? key : undefined;
        current != null && !dirty.has(current);
        current = last.parents.get(current)
      ) {
        dirty.add(current);
      }
    }
    for (const key of change.removed) {
      if (last.nodes.has(key) && last.parents.get(key) !== null) {
        dirty.add(key);
      }
    }
    if ([...dirty].some((key) => last.repeated.has(key) || change.removed.has(key))) {
      this.#inputs = [];
      return this.project(params, inputs, undefined);
    }
    for (const key of change.removed) {
      last.nodes.delete(key);
      last.parents.delete(key);
      last.rootKeys.delete(key);
    }
    if (dirty.size === 0 && !change.reordered) {
      return this.#roots;
    }
    // A repeated row was built in more than one place; its kept node may be from the other one.
    const build = createSessionTreeBuilder(params, last, this.#nodes, (key) =>
      dirty.has(key) || last.repeated.has(key) ? undefined : last.nodes.get(key),
    );
    const rebuilt = new Map<string, SidebarRecentSession>();
    // An unlisted lineage root is placed as a root without being a listed row; built on a miss.
    let unlisted: Map<string, GatewaySessionRow> | undefined;
    for (const key of dirty) {
      if (last.parents.get(key) !== null) {
        continue;
      }
      const row =
        params.rowsByKey.get(key) ??
        (unlisted ??= new Map(params.roots.map((root) => [root.key, root]))).get(key);
      if (row) {
        rebuilt.set(key, build(row, false, new Set(), null));
      }
    }
    // Root order follows the structure's roots; membership is the last full pass's.
    this.#roots = change.reordered
      ? params.roots.flatMap((row) =>
          last.rootKeys.has(row.key) ? [rebuilt.get(row.key) ?? last.nodes.get(row.key)!] : [],
        )
      : this.#roots.map((node) => rebuilt.get(node.key) ?? node);
    return this.#roots;
  }
}
