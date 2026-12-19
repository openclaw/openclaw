import type { GatewaySessionRow } from "../api/types.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import { workflowContinuationFor, workflowContinuations } from "../lib/sessions/navigation.ts";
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
    attention: summarizeSidebarSessionAttention(
      [...childAttention, ...unloadedAttention].filter((attention) => attention.kind !== "error"),
    ),
    unreadChildCount,
    runningChildCount,
    queuedChildCount,
    workspaceConflictCount,
    ...(onlySubagents ? { unreadHiddenRuns } : {}),
  };
}

export function isIndependentSessionRoot(
  row: GatewaySessionRow | undefined,
  grouping: SidebarSessionsGrouping,
  previewRoot?: (row: GatewaySessionRow) => boolean,
) {
  return (
    row &&
    ((grouping === "category" && row.category?.trim() && !isSubagentSessionKey(row.key)) ||
      ((grouping === "category" || grouping === "none") && previewRoot?.(row)))
  );
}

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

  const nestedKeys = new Set<string>();
  const sourceRows = new WeakMap<SidebarRecentSession, GatewaySessionRow>();
  const build = (
    row: GatewaySessionRow,
    isChild: boolean,
    ancestors: Set<string>,
    background?: SidebarRecentSession,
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
              !isIndependentSessionRoot(rowsByKey.get(key), grouping, params.previewRoot) &&
              (params.isChildSessionVisible?.(row.key, key, rowsByKey.get(key)) ?? true),
          );
    const ownsAncestor = !ancestors.has(row.key);
    ancestors.add(row.key);
    const navigationChildKeys: string[] = [];
    const childLoadParentKeys = new Set<string>([row.key]);
    const next = !isChild && !row.archived ? workflowContinuationFor(row, rootCopies) : undefined;
    let continuation = next && !ancestors.has(next.key) ? next : undefined;
    const descendants: SidebarRecentSession[] = [];
    if (background) {
      descendants.push(background);
      navigationChildKeys.push(...background.childSessionKeys);
      for (const key of background.childLoadParentKeys ?? []) {
        childLoadParentKeys.add(key);
      }
    }
    for (const key of childSessionKeys) {
      const child = rowsByKey.get(key);
      if (
        child?.workflowContinuation &&
        child.forkSource?.sessionKey === row.key &&
        child.forkSource.sessionId === row.sessionId &&
        !ancestors.has(key)
      ) {
        continuation = child;
        continue;
      }
      const projectedChild = child && !ancestors.has(key) ? build(child, true, ancestors) : null;
      navigationChildKeys.push(
        ...(isSubagentSessionKey(key)
          ? (projectedChild?.childSessionKeys ?? [])
          : [projectedChild?.key ?? key]),
      );
      if (isSubagentSessionKey(key)) {
        for (const parentKey of projectedChild?.childLoadParentKeys ?? []) {
          childLoadParentKeys.add(parentKey);
        }
      }
      if (projectedChild) {
        descendants.push(projectedChild);
      }
    }
    const foldedChildren = descendants.flatMap((child) =>
      child === background || isSubagentSessionKey(child.key) ? child.children : [child],
    );
    const children = compareSessions
      ? foldedChildren.toSorted((a, b) => compareSessions(sourceRows.get(a)!, sourceRows.get(b)!))
      : foldedChildren;
    children.forEach((child) => nestedKeys.add(child.key));
    const projected = toSidebarSession(row, isChild || Boolean(continuation));
    const unloadedChildKeys = childSessionKeys.filter((key) => !rowsByKey.has(key));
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
      ...(row.workflowContinuation
        ? { backgroundTaskCount: (background?.backgroundTaskCount ?? 0) + (row.movedRunId ? 1 : 0) }
        : {}),
      active: projected.active || Boolean(background?.active),
      visuallyActive: projected.visuallyActive || Boolean(background?.visuallyActive),
      ownAttention: projected.attention,
      ownWorkspaceConflictCount: projected.workspaceConflictCount,
      subagentSummary,
      attention: attention === projected.attention ? { ...attention } : attention,
      childSessionKeys: navigationChildKeys,
      childLoadParentKeys:
        navigationChildKeys.length > 0 || childSessionKeys.length > 0
          ? [...childLoadParentKeys]
          : [],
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
    const foreground = continuation ? build(continuation, isChild, ancestors, session) : session;
    if (continuation?.movedRunId) {
      sourceRows.set(foreground, row);
    }
    if (ownsAncestor) {
      ancestors.delete(row.key);
    }
    return foreground;
  };

  const rootKeys = new Set(roots.filter((row) => row.archived !== true).map((row) => row.key));
  const visibleRoots = roots.filter((row) => {
    if (isSubagentSessionKey(row.key)) {
      return false;
    }
    if (isIndependentSessionRoot(row, grouping, params.previewRoot)) {
      return true;
    }
    if (params.pendingLineage?.has(row.key)) {
      return false;
    }
    const parentKey = resolveSidebarSessionParentKey(row, mainSessionKeys);
    if (parentKey && rootKeys.has(parentKey) && !isSubagentSessionKey(parentKey)) {
      return false;
    }
    return true;
  });
  const rootCopies = workflowContinuations(visibleRoots.filter((row) => !row.archived));
  const foldedKeys = new Set<string>();
  if (rootCopies.size) {
    for (const row of visibleRoots) {
      const next = !row.archived && workflowContinuationFor(row, rootCopies);
      if (next) {
        foldedKeys.add(next.key);
      }
    }
  }
  const projectedRoots = visibleRoots
    .filter((row) => !foldedKeys.has(row.key))
    .map((row) => build(row, false, new Set()));
  return projectedRoots.filter((row) => !nestedKeys.has(row.key));
}
