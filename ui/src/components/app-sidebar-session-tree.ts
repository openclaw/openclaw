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

function summarizeChildren(
  children: readonly SidebarRecentSession[],
  unloadedAttention: readonly SidebarSessionAttention[],
  onlySubagents = false,
) {
  const childAttention: SidebarSessionAttention[] = [];
  let unreadChildCount = 0;
  let runningChildCount = 0;
  let queuedChildCount = 0;
  let workspaceConflictCount = 0;
  const unreadHiddenRuns: SidebarRecentSession[] = [];
  for (const child of children) {
    if (onlySubagents && !isSubagentSessionKey(child.key)) {
      // Persistent children keep their own activity, but their hidden runs still fold upward.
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
    // A hidden run counts only while reading its parent can acknowledge it.
    unreadChildCount +=
      Number(onlySubagents ? isAcknowledgeableHiddenRun(child) : child.unread) +
      (descendants?.unreadChildCount ?? 0);
    const visuallyActive = child.isRunVisuallyActive ?? child.hasActiveRun;
    runningChildCount +=
      Number(childShowsParentWorking(child)) + (descendants?.runningChildCount ?? 0);
    queuedChildCount +=
      Number(visuallyActive && child.status === "queued") + (descendants?.queuedChildCount ?? 0);
    workspaceConflictCount += onlySubagents
      ? (child.ownWorkspaceConflictCount ?? 0) + (descendants?.workspaceConflictCount ?? 0)
      : (child.workspaceConflictCount ?? 0);
    if (onlySubagents) {
      if (isAcknowledgeableHiddenRun(child)) {
        unreadHiddenRuns.push(child);
      }
      unreadHiddenRuns.push(...(descendants?.unreadHiddenRuns ?? []));
    }
  }
  return {
    // Terminal failures belong to the child transcript, not the parent's current state.
    attention: summarizeSidebarSessionAttention(
      [...childAttention, ...unloadedAttention].filter((attention) => attention.kind !== "error"),
    ),
    unreadChildCount,
    runningChildCount,
    queuedChildCount,
    workspaceConflictCount,
    // Hidden runs have no row to open, so their parent acknowledges them.
    ...(onlySubagents ? { unreadHiddenRuns } : {}),
  };
}

/**
 * Pure projection of flat session rows into the sidebar's parent/child tree.
 * Child links come from both directions (parent childSessions lists and child
 * spawnedBy/parentSessionKey backrefs); the ancestor set guards against cycles
 * in malformed link data.
 */
export function projectSessionTree(params: {
  roots: readonly GatewaySessionRow[];
  grouping?: SidebarSessionsGrouping;
  previewRoot?: (row: GatewaySessionRow) => boolean;
  pendingLineage?: ReadonlySet<string>;
  mainSessionKeys?: ReadonlySet<string>;
  rowsByKey: ReadonlyMap<string, GatewaySessionRow>;
  childKeysByParent?: ReadonlyMap<string, readonly string[]>;
  loadingChildKeys: ReadonlySet<string>;
  isChildSessionVisible?: (parentKey: string, childKey: string, row?: GatewaySessionRow) => boolean;
  /** Orders each parent's children like the roots; omitted keeps link order. */
  compareSessions?: (a: GatewaySessionRow, b: GatewaySessionRow) => number;
  resolveAttention: (row: Pick<GatewaySessionRow, "key" | "agentId">) => SidebarSessionAttention;
  toSidebarSession: (row: GatewaySessionRow, isChild?: boolean) => SidebarRecentSession;
}): SidebarRecentSession[] {
  const {
    roots,
    grouping = "category",
    mainSessionKeys = new Set<string>(),
    rowsByKey,
    loadingChildKeys,
    compareSessions,
    resolveAttention,
    toSidebarSession,
  } = params;
  let childKeysByParent = params.childKeysByParent;

  const isIndependentRoot = (row: GatewaySessionRow | undefined) =>
    row &&
    ((grouping === "category" && row.category?.trim() && !isSubagentSessionKey(row.key)) ||
      ((grouping === "category" || grouping === "none") && params.previewRoot?.(row)));

  const nestedKeys = new Set<string>();
  const sourceRows = new WeakMap<SidebarRecentSession, GatewaySessionRow>();
  const build = (
    row: GatewaySessionRow,
    isChild: boolean,
    ancestors: Set<string>,
  ): SidebarRecentSession => {
    const childSessionKeys =
      row.archived === true
        ? []
        : (
            (childKeysByParent ??= collectSidebarSessionChildKeys(rowsByKey, mainSessionKeys)).get(
              normalizeDefaultMainSessionAliasForUi(row.key),
            ) ?? []
          ).filter(
            (key) =>
              !isIndependentRoot(rowsByKey.get(key)) &&
              (params.isChildSessionVisible?.(row.key, key, rowsByKey.get(key)) ?? true),
          );
    const ownsAncestor = !ancestors.has(row.key);
    ancestors.add(row.key);
    const navigationChildKeys: string[] = [];
    const childLoadParentKeys = new Set<string>([row.key]);
    const descendants = childSessionKeys.flatMap((key) => {
      const child = rowsByKey.get(key);
      const projectedChild = child && !ancestors.has(key) ? build(child, true, ancestors) : null;
      navigationChildKeys.push(
        ...(isSubagentSessionKey(key) ? (projectedChild?.childSessionKeys ?? []) : [key]),
      );
      if (isSubagentSessionKey(key)) {
        for (const parentKey of projectedChild?.childLoadParentKeys ?? []) {
          childLoadParentKeys.add(parentKey);
        }
      }
      return projectedChild ? [projectedChild] : [];
    });
    // Runs contribute to the same transitive fold as persistent children, but
    // only persistent sessions participate in sidebar navigation and expansion.
    const foldedChildren = descendants.flatMap((child) =>
      isSubagentSessionKey(child.key) ? child.children : [child],
    );
    // Link order follows session keys; folded run children join their siblings here.
    const children = compareSessions
      ? foldedChildren.toSorted((a, b) => compareSessions(sourceRows.get(a)!, sourceRows.get(b)!))
      : foldedChildren;
    children.forEach((child) => nestedKeys.add(child.key));
    // Aliased map entries can share row.key with an ancestor; only remove our own entry.
    if (ownsAncestor) {
      ancestors.delete(row.key);
    }
    const projected = toSidebarSession(row, isChild);
    const unloadedChildKeys = childSessionKeys.filter((key) => !rowsByKey.has(key));
    // Parents expose only direct unloaded keys. Loaded descendants fold transitively;
    // terminal outcomes still require child details.
    const unloadedAttention = unloadedChildKeys.map((key) => ({
      key,
      attention: resolveAttention({
        key,
        agentId: parseAgentSessionKey(key)?.agentId ?? projected.agentId,
      }),
    }));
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
    // Sum descendants before adding the parent's conflicts, then clamp once.
    const workspaceConflictCount = Math.min(
      Number.MAX_SAFE_INTEGER,
      (projected.workspaceConflictCount ?? 0) + summary.workspaceConflictCount,
    );
    // The Gateway flag includes the row's own live or queued subagent run.
    // Only an idle row proves unloaded descendant work from that flag alone.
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
      // Hidden runs still need reads to discover their persistent descendants.
      childLoadParentKeys: childSessionKeys.length > 0 ? [...childLoadParentKeys] : [],
      children,
      loadingChildren: [...childLoadParentKeys].some((key) => loadingChildKeys.has(key)),
      hasRunningDescendant: descendants.some(
        (child) =>
          child.hasRunningDescendant ||
          (child.status !== "queued" && childShowsParentWorking(child)),
      ),
      containsActiveDescendant: children.some(
        (child) => child.active || child.visuallyActive || child.containsActiveDescendant,
      ),
      workspaceConflictCount: workspaceConflictCount || undefined,
      runningChildCount: Math.max(summary.runningChildCount, hasUnloadedDescendantRun ? 1 : 0),
    };
    sourceRows.set(session, row);
    return session;
  };

  const rootKeys = new Set(roots.filter((row) => row.archived !== true).map((row) => row.key));
  const reattachedRoots = new Set<string>();
  const projectedRoots = roots
    .filter((row) => {
      if (isSubagentSessionKey(row.key)) {
        return false;
      }
      if (isIndependentRoot(row)) {
        return true;
      }
      if (params.pendingLineage?.has(row.key)) {
        return false;
      }
      const parentKey = resolveSidebarSessionParentKey(row, mainSessionKeys);
      if (parentKey && rootKeys.has(parentKey) && !isSubagentSessionKey(parentKey)) {
        return false;
      }
      // A category admits a fallback root, not an independent branch. A cached
      // parent or folded run can still attach it under a projected ancestor.
      if (row.category?.trim() || (parentKey && isSubagentSessionKey(parentKey))) {
        reattachedRoots.add(row.key);
      }
      return true;
    })
    .map((row) => build(row, false, new Set()));
  // A missing or archived ancestor cannot reattach a row; keep its existing root fallback.
  return projectedRoots.filter((row) => !reattachedRoots.has(row.key) || !nestedKeys.has(row.key));
}
