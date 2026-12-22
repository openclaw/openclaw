import {
  isCronSessionDisplayKey,
  isSystemCreatedSessionRow,
} from "../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { activeSessionAgentStatus } from "../lib/session-attention.ts";
import {
  sessionMatchesArchivedFilter,
  type SessionArchivedFilter,
} from "../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  parseAgentSessionKey,
  resolveUiConversationIdentity,
  isSubagentSessionKey,
  normalizeDefaultMainSessionAliasForUi,
} from "../lib/sessions/session-key.ts";
import {
  canPromoteSidebarSession,
  resolveUiSessionPlacementParentKey,
  sidebarChildren,
} from "../lib/sessions/sidebar-placement.ts";

export function isImplicitHomeLinkedRoot(row: GatewaySessionRow): boolean {
  return (
    row.createdVia === "operator" &&
    row.spawnDepth === 0 &&
    !row.parentSessionId &&
    !row.spawnedBy &&
    !row.forkSource &&
    row.forkedFromParent !== true &&
    !isSubagentSessionKey(row.key)
  );
}

export function resolveSidebarSessionParentKey(
  row: GatewaySessionRow | undefined,
  mainSessionKeys: ReadonlySet<string>,
  listedParentKey?: string,
): string | undefined {
  if ((row?.sidebarRoot || row?.sidebarParentHidden) && !isSubagentSessionKey(row.key)) {
    return undefined;
  }
  const parentKey = resolveUiSessionPlacementParentKey(row) ?? listedParentKey;
  if (
    parentKey &&
    row &&
    isImplicitHomeLinkedRoot(row) &&
    [...mainSessionKeys].some((key) => areUiSessionKeysEquivalent(key, parentKey))
  ) {
    return undefined;
  }
  return parentKey;
}

export function isSidebarSessionChild(row: GatewaySessionRow, context: ApplicationContext) {
  const parent = resolveUiSessionPlacementParentKey(row);
  if (!parent || !isImplicitHomeLinkedRoot(row)) {
    return canPromoteSidebarSession(row, Boolean(parent));
  }
  const main = resolveUiConversationIdentity(
    { agentsList: context.agents.state.agentsList, hello: context.gateway.snapshot.hello },
    "main",
    parseAgentSessionKey(row.key)?.agentId ?? row.agentId,
  );
  return canPromoteSidebarSession(row, !areUiSessionKeysEquivalent(main.sessionKey, parent));
}

export function collectSidebarSessionChildKeys(
  rowsByKey: ReadonlyMap<string, GatewaySessionRow>,
  mainSessionKeys: ReadonlySet<string>,
): Map<string, string[]> {
  const children = new Map<string, Set<string>>();
  const childrenForParent = (normalizedKey: string) => {
    let keys = children.get(normalizedKey);
    if (!keys) {
      keys = new Set<string>();
      children.set(normalizedKey, keys);
    }
    return keys;
  };
  for (const row of rowsByKey.values()) {
    let keys: Set<string> | undefined;
    for (const childKey of sidebarChildren(row)) {
      const parent = resolveSidebarSessionParentKey(
        rowsByKey.get(childKey),
        mainSessionKeys,
        row.key,
      );
      if (areUiSessionKeysEquivalent(parent, row.key)) {
        keys ??= childrenForParent(normalizeDefaultMainSessionAliasForUi(row.key));
        keys.add(childKey);
      }
    }
  }
  for (const row of rowsByKey.values()) {
    const parent = resolveSidebarSessionParentKey(row, mainSessionKeys);
    if (parent) {
      childrenForParent(normalizeDefaultMainSessionAliasForUi(parent)).add(row.key);
    }
  }
  return new Map(Array.from(children, ([parent, keys]) => [parent, [...keys]]));
}

export function isAcknowledgeableHiddenRun(
  row: Pick<GatewaySessionRow, "key" | "unread" | "status" | "archived" | "agentStatus">,
): boolean {
  return (
    isSubagentSessionKey(row.key) &&
    row.archived !== true &&
    row.unread === true &&
    row.status !== "failed" &&
    row.status !== "timeout" &&
    !activeSessionAgentStatus(row)?.attention
  );
}

function collectSessionDescendantRows(
  rows: readonly GatewaySessionRow[],
  parentKey: string,
  subagentsOnly = false,
): GatewaySessionRow[] {
  const rowsByKey = new Map(rows.map((row) => [row.key, row]));
  const childKeysByParent = collectSidebarSessionChildKeys(rowsByKey, new Set());
  const visited = new Set<string>([parentKey]);
  const descendants: GatewaySessionRow[] = [];
  const visit = (key: string) => {
    if (rowsByKey.get(key)?.archived) {
      return;
    }
    for (const childKey of childKeysByParent.get(normalizeDefaultMainSessionAliasForUi(key)) ??
      []) {
      const child = rowsByKey.get(childKey);
      if (
        !child ||
        child.archived ||
        (subagentsOnly && !isSubagentSessionKey(childKey)) ||
        visited.has(childKey)
      ) {
        continue;
      }
      visited.add(childKey);
      descendants.push(child);
      visit(childKey);
    }
  };
  visit(parentKey);
  return descendants;
}

export function collectUnreadHiddenRunRows(
  rows: readonly GatewaySessionRow[],
  parentKey: string,
): GatewaySessionRow[] {
  return collectSessionDescendantRows(rows, parentKey, true).filter(isAcknowledgeableHiddenRun);
}

export function collectPromotedMainChildRows(input: {
  rows: readonly GatewaySessionRow[];
  childKeysByParent: ReadonlyMap<string, readonly string[]>;
  mainSessionKeys: ReadonlySet<string>;
  scopedRootKeys: ReadonlySet<string>;
  showCron: boolean;
  showSystem: boolean;
  archivedFilter: SessionArchivedFilter;
}): GatewaySessionRow[] {
  const parents = new Set([...input.mainSessionKeys].map(normalizeDefaultMainSessionAliasForUi));
  const promoted = new Set<string>();
  for (const parent of parents) {
    for (const key of input.childKeysByParent.get(parent) ?? []) {
      if (isSubagentSessionKey(key)) {
        parents.add(normalizeDefaultMainSessionAliasForUi(key));
      } else {
        promoted.add(key);
      }
    }
  }
  return input.rows.filter(
    (row) =>
      promoted.has(row.key) &&
      !input.scopedRootKeys.has(row.key) &&
      !isSubagentSessionKey(row.key) &&
      sessionMatchesArchivedFilter(row, input.archivedFilter) &&
      (input.showCron || !isCronSessionDisplayKey(row.key)) &&
      (input.showSystem || !isSystemCreatedSessionRow(row)),
  );
}
