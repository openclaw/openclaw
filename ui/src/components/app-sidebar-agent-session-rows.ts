import { isCronRunSessionKey } from "../../../src/sessions/session-key-utils.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import {
  filterVisibleSessionRows,
  sessionMatchesArchivedFilter,
} from "../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isSubagentSessionKey,
  normalizeAgentId,
  normalizeDefaultMainSessionAliasForUi,
  parseAgentSessionKey,
  resolveUiDefaultAgentId,
  resolveUiSessionRowAgentId,
  retainUiSessionKeyMemos,
} from "../lib/sessions/session-key.ts";
import { projectSidebarAgentVisibility } from "./app-sidebar-session-archive-visibility.ts";
import {
  collectCategorizedChildRootRows,
  collectSidebarSessionRowsByKey,
  findSidebarSessionInTree,
  type SidebarSessionNavigationState,
} from "./app-sidebar-session-navigation-logic.ts";
import { applySidebarSessionOwnerFilter } from "./app-sidebar-session-ownership.ts";
import {
  collectPromotedMainChildRows,
  collectSidebarSessionChildKeys,
} from "./app-sidebar-session-parent.ts";
import { projectSessionTree, type SidebarSessionNodeCache } from "./app-sidebar-session-tree.ts";
import {
  type SidebarSavedPinTime,
  SIDEBAR_SESSION_NO_ATTENTION,
  summarizeSidebarSessionAttention,
  type SidebarRecentSession,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";
import {
  sameSidebarPresentation,
  sidebarInitialChildLoading,
  type SidebarProjectionMemo,
} from "./sidebar-projection-cache.ts";

type AgentSessionRowsHost = {
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  readonly sessionDataContext:
    | Pick<ApplicationContext, "agents" | "gateway" | "sessions">
    | undefined;
  readonly sessionData: SessionDataOwner;
  selectedAgentMainSessionKey(agentId: string): string;
  readonly sessionsShowCron: boolean;
  readonly sessionsShowSystem: boolean;
  readonly gatewayTimeForSavedPin: SidebarSavedPinTime;
  readonly sessionsStatusFilter: SidebarSessionStatusFilter;
  readonly sessionInvolvingMeFilterActive: boolean;
  readonly sidebarSessionNodes?: SidebarSessionNodeCache;
};

export function sidebarSessionVisibilityOptions(
  host: Pick<
    AgentSessionRowsHost,
    "sessionsShowCron" | "sessionsShowSystem" | "sessionsStatusFilter"
  >,
  agentId: string,
  defaultAgentId = agentId,
  filterByAgent = false,
) {
  return {
    agentId,
    defaultAgentId,
    filterByAgent,
    showCron: host.sessionsShowCron,
    showSystem: host.sessionsShowSystem,
    archivedFilter: host.sessionsStatusFilter,
  };
}

/**
 * Every row field the structural pass reads: visibility, parent links, and root and child
 * membership. Any change to one of them rebuilds the structure. Order is not listed here:
 * the sort comparator itself detects an order change (see SidebarAgentRowsStructure).
 */
const SIDEBAR_STRUCTURAL_FIELDS = [
  "agentId",
  "kind",
  "isDock",
  "archived",
  "snoozedUntil",
  "category",
  "hiddenFromInvolvingMe",
  "sidebarRoot",
  "sidebarParentHidden",
  "sidebarParentKey",
  "parentSessionKey",
  "spawnedBy",
  "spawnDepth",
  "parentSessionId",
  "forkSource",
  "forkedFromParent",
  "childSessions",
  "sidebarMoves",
  // isSystemCreatedSessionRow
  "createdVia",
  "createdActor",
  "createdSurface",
  "classification",
  "label",
  "displayName",
  "subject",
] as const satisfies readonly (keyof GatewaySessionRow)[];

function sameSidebarStructure(a: GatewaySessionRow, b: GatewaySessionRow) {
  return SIDEBAR_STRUCTURAL_FIELDS.every(
    (field) => a[field] === b[field] || sameSidebarPresentation(a[field] ?? null, b[field] ?? null),
  );
}

type SidebarAgentRowsPlan = {
  roots: GatewaySessionRow[];
  rowsByKey: Map<string, GatewaySessionRow>;
  childKeysByParent: Map<string, string[]>;
  isChildSessionVisible: (parentKey: string, childKey: string, row?: GatewaySessionRow) => boolean;
  /** Rechecked for every source row before reuse; nonzero when hidden by live state. */
  liveHiddenState: (row: GatewaySessionRow) => number;
  mainSessionKeys: ReadonlySet<string>;
  selectedFallback: GatewaySessionRow | undefined;
  /** roots[sortedFrom, sortedTo) are placed by the comparator; the rest keep their slot. */
  sortedFrom: number;
  sortedTo: number;
};

type SidebarAgentRowsSources = readonly (readonly [string, readonly GatewaySessionRow[]])[];

/**
 * The structural pass of one sidebar rows owner. It is reused while the global inputs are
 * unchanged and every source row keeps its membership and structural fields; such rows are
 * swapped in place, and a root whose sort position changed moves alone. Any other change,
 * or a snooze deadline passing, rebuilds once. Lifetime: one per sidebar element, holding
 * one plan and the source rows it was built from.
 */
export class SidebarAgentRowsStructure {
  #inputs: readonly unknown[] = [];
  #sources = new Map<
    string,
    { rows: readonly GatewaySessionRow[]; byKey: Map<string, GatewaySessionRow> }
  >();
  #plan: SidebarAgentRowsPlan | undefined;
  #liveHidden = new Map<string, number>();
  #until = Infinity;
  /** Bumped on every full structural pass; memos of structural facts reset on a change. */
  revision = 0;
  /** Keys of every source row at the last full pass. */
  keys: ReadonlySet<string> = new Set();

  read(
    inputs: readonly unknown[],
    sources: SidebarAgentRowsSources,
    compareSessions: (a: GatewaySessionRow, b: GatewaySessionRow) => number,
    build: () => SidebarAgentRowsPlan,
  ): SidebarAgentRowsPlan {
    const plan = this.#plan;
    const replaced =
      plan &&
      Date.now() < this.#until &&
      inputs.length === this.#inputs.length &&
      inputs.every((input, index) => Object.is(input, this.#inputs[index]))
        ? this.#replacements(sources, plan.liveHiddenState)
        : undefined;
    if (plan && replaced) {
      for (const [previous, row] of replaced) {
        if (plan.rowsByKey.get(row.key) === previous) {
          plan.rowsByKey.set(row.key, row);
        }
        if (plan.selectedFallback === previous) {
          plan.selectedFallback = row;
        }
      }
      // One pass over the roots; a single moved root is re-inserted and more re-sort once.
      const { roots, sortedFrom, sortedTo } = plan;
      let moved = -1;
      let moves = 0;
      for (let index = 0; index < roots.length && replaced.size > 0; index += 1) {
        const row = replaced.get(roots[index]!);
        if (!row) {
          continue;
        }
        if (index >= sortedFrom && index < sortedTo && compareSessions(roots[index]!, row) !== 0) {
          moved = index;
          moves += 1;
        }
        roots[index] = row;
      }
      if (moves > 1) {
        const sorted = roots.slice(sortedFrom, sortedTo).toSorted(compareSessions);
        sorted.forEach((row, offset) => (roots[sortedFrom + offset] = row));
      } else if (moves === 1) {
        const [row] = roots.splice(moved, 1);
        let at = sortedFrom;
        while (at < sortedTo - 1 && compareSessions(roots[at]!, row!) <= 0) {
          at += 1;
        }
        roots.splice(at, 0, row!);
      }
      return plan;
    }
    // Sampled before the build, so a snooze that expires during it still schedules a rebuild.
    const now = Date.now();
    const next = build();
    this.#inputs = inputs;
    this.#plan = next;
    this.#until = Infinity;
    this.#liveHidden = new Map();
    this.revision += 1;
    this.#sources = new Map(
      sources.map(([slot, rows]) => {
        for (const row of rows) {
          if (row.snoozedUntil !== undefined && row.snoozedUntil > now) {
            this.#until = Math.min(this.#until, row.snoozedUntil);
          }
          const hidden = next.liveHiddenState(row);
          if (hidden) {
            this.#liveHidden.set(row.key, hidden);
          }
        }
        return [slot, { rows, byKey: new Map(rows.map((row) => [row.key, row])) }];
      }),
    );
    this.keys = new Set(
      Array.from(this.#sources.values(), (source) => [...source.byKey.keys()]).flat(),
    );
    retainUiSessionKeyMemos(this.keys);
    return next;
  }

  /**
   * Rows replaced since the last read, or undefined after a membership, structural, archive
   * or deletion change.
   */
  #replacements(
    sources: SidebarAgentRowsSources,
    liveHiddenState: (row: GatewaySessionRow) => number,
  ) {
    if (sources.length !== this.#sources.size) {
      return undefined;
    }
    const replaced = new Map<GatewaySessionRow, GatewaySessionRow>();
    for (const [slot, rows] of sources) {
      const held = this.#sources.get(slot);
      if (!held || held.rows.length !== rows.length) {
        return undefined;
      }
      const same = held.rows === rows;
      for (const row of rows) {
        if (liveHiddenState(row) !== (this.#liveHidden.get(row.key) ?? 0)) {
          return undefined;
        }
        if (same) {
          continue;
        }
        const previous = held.byKey.get(row.key);
        if (!previous || (previous !== row && !sameSidebarStructure(previous, row))) {
          return undefined;
        }
        if (previous !== row) {
          const earlier = replaced.get(previous);
          if (earlier && earlier !== row) {
            return undefined;
          }
          replaced.set(previous, row);
          held.byKey.set(row.key, row);
        }
      }
      held.rows = rows;
    }
    // A row object shared by several sources that only some of them replaced: the build's
    // source precedence decides which copy wins, so rebuild instead of guessing.
    if (replaced.size > 0) {
      for (const [, rows] of sources) {
        if (rows.some((row) => replaced.has(row))) {
          return undefined;
        }
      }
    }
    return replaced;
  }
}

type SidebarAgentSessionRowsInput = {
  host: AgentSessionRowsHost;
  navigationState: SidebarSessionNavigationState;
  selected: string;
  agentIds: readonly string[];
  result?: SessionsListResult | null;
  compareSessions: (a: GatewaySessionRow, b: GatewaySessionRow) => number;
  resolveAttention: Parameters<typeof projectSessionTree>[0]["resolveAttention"];
  /**
   * The route facts the structure reads: the current session and its active row. `stable`
   * says the active row and lineage root are listed members, so they leave it unchanged.
   */
  route: { sessionKey: string; activeKey: string | null; stable: boolean };
  /** Reuses the structural pass while `inputs` (every global input it reads) are unchanged. */
  structure?: { cache: SidebarAgentRowsStructure; inputs: readonly unknown[] };
};

export function projectSidebarAgentSessionRows(
  input: SidebarAgentSessionRowsInput,
): SidebarRecentSession[] {
  const { host, navigationState, selected, result, compareSessions, structure } = input;
  const grouped = result !== undefined;
  const lineageRoot = host.sessionData.activeSessionLineageRoot;
  const plan = structure
    ? structure.cache.read(
        structure.inputs,
        [
          ["rows", (grouped ? result : host.sessionData.resultForAgent(selected))?.sessions ?? []],
          ["visible", navigationState.visibleSessionRows],
          // A listed lineage root is already rechecked as a row; only an unlisted one is a
          // source of its own, so switching between listed sessions keeps the structure.
          ["lineage", lineageRoot && !input.route.stable ? [lineageRoot] : []],
          ...Object.entries(host.sessionData.childSessionRowsByParent).map(
            ([parentKey, rows]) => [`child:${parentKey}`, rows] as const,
          ),
        ],
        compareSessions,
        () => buildSidebarAgentRowsPlan(input),
      )
    : buildSidebarAgentRowsPlan(input);
  const { selectedFallback } = plan;
  const projected = projectSessionTree({
    pendingLineage: grouped ? undefined : host.sessionData.sidebarContinuation?.pendingLineage,
    previewRoot: grouped ? undefined : host.sessionDataContext?.sessions.sidebarRootPreview,
    mainSessionKeys: plan.mainSessionKeys,
    grouping: host.effectiveSessionsGrouping(),
    roots: plan.roots,
    rowsByKey: plan.rowsByKey,
    childKeysByParent: plan.childKeysByParent,
    loadingChildKeys: sidebarInitialChildLoading(host.sessionData),
    isChildSessionVisible: plan.isChildSessionVisible,
    compareSessions,
    resolveAttention: input.resolveAttention,
    toSidebarSession: navigationState.toSidebarSession,
    nodes: host.sidebarSessionNodes,
  });
  if (
    selectedFallback &&
    !findSidebarSessionInTree(projected, (row) => row.key === selectedFallback.key)
  ) {
    projected.unshift(navigationState.toSidebarSession(selectedFallback));
  }
  return projected;
}

function buildSidebarAgentRowsPlan({
  host,
  navigationState,
  selected,
  agentIds,
  result,
  compareSessions,
  route,
}: SidebarAgentSessionRowsInput): SidebarAgentRowsPlan {
  const grouped = result !== undefined;
  const allAgents = grouped || host.sessionData.sessionsAgentId === null;
  const defaultAgentId = resolveUiDefaultAgentId({
    agentsList: host.sessionDataContext?.agents.state.agentsList,
    hello: host.sessionDataContext?.gateway.snapshot.hello,
  });
  const allowedAgents = new Set(agentIds);
  const inScope = (row: GatewaySessionRow) =>
    !grouped || allowedAgents.has(resolveUiSessionRowAgentId(row, defaultAgentId));
  const lineageRoot = host.sessionData.activeSessionLineageRoot;
  const knownRows = grouped
    ? collectSidebarSessionRowsByKey({
        rows: [...(lineageRoot ? [lineageRoot] : []), ...navigationState.visibleSessionRows],
        childRowsByParent: host.sessionData.childSessionRowsByParent,
      })
    : null;
  const loadedAgentId = normalizeAgentId(host.sessionData.sessionsAgentId ?? "");
  const routeAgentId = normalizeAgentId(navigationState.selectedAgentId);
  const visibilityOptions = sidebarSessionVisibilityOptions(
    host,
    selected,
    defaultAgentId,
    !allAgents,
  );
  const visibility = projectSidebarAgentVisibility(
    host,
    selected,
    (grouped ? result : host.sessionData.resultForAgent(selected))?.sessions ?? [],
    allAgents
      ? (key) => resolveUiSessionRowAgentId(knownRows?.get(key) ?? { key }, defaultAgentId)
      : undefined,
  );
  const {
    childSessionRowsByParent,
    isSessionHidden,
    isChildSessionVisible,
    liveHiddenState,
    rows,
  } = visibility;
  const rowsByKey = new Map(rows.map((row) => [row.key, row]));
  const sessionRowsByKey = collectSidebarSessionRowsByKey({
    rows,
    childRowsByParent: childSessionRowsByParent,
  });
  const mainSessionKeys = new Set<string>();
  for (const agentId of agentIds) {
    const mainKey = host.selectedAgentMainSessionKey(agentId);
    mainSessionKeys.add(normalizeDefaultMainSessionAliasForUi(mainKey));
  }
  const isMainSession = (key: string) =>
    mainSessionKeys.has(normalizeDefaultMainSessionAliasForUi(key));
  const usesNavigationOrder = !allAgents && selected === routeAgentId && selected === loadedAgentId;
  const rootRows = usesNavigationOrder
    ? navigationState.visibleSessionRows.flatMap((session) => {
        const row = rowsByKey.get(session.key);
        return row ? [row] : [];
      })
    : filterVisibleSessionRows(rows.filter(inScope), visibilityOptions).toSorted(compareSessions);
  const lineageAgentId = normalizeAgentId(
    parseAgentSessionKey(lineageRoot?.key ?? "")?.agentId ?? "",
  );
  const selectedFallback = navigationState.visibleSessionRows.find(
    (session) =>
      (grouped ? inScope(session) : selected === routeAgentId || lineageAgentId === selected) &&
      session.key === route.activeKey &&
      (!host.sessionInvolvingMeFilterActive || rowsByKey.has(session.key)) &&
      !isSessionHidden(session) &&
      !isMainSession(session.key),
  );
  const scopedRootRows = rootRows.filter((row) => !isMainSession(row.key));
  let lineagePushed = false;
  const lineageRouteAgentId = normalizeAgentId(
    parseAgentSessionKey(route.sessionKey)?.agentId ?? "",
  );
  if (
    lineageRoot &&
    (!host.sessionInvolvingMeFilterActive || rowsByKey.has(lineageRoot.key)) &&
    !isSessionHidden(lineageRoot) &&
    (areUiSessionKeysEquivalent(lineageRoot.key, route.sessionKey) ||
      (lineageRoot.isDock !== true &&
        (host.sessionsShowCron || !isCronRunSessionKey(lineageRoot.key)) &&
        sessionMatchesArchivedFilter(lineageRoot, host.sessionsStatusFilter))) &&
    (grouped
      ? inScope(lineageRoot)
      : lineageAgentId === selected || lineageRouteAgentId === selected) &&
    !isMainSession(lineageRoot.key) &&
    !scopedRootRows.some((row) => row.key === lineageRoot.key)
  ) {
    scopedRootRows.push(lineageRoot);
    lineagePushed = true;
  }
  const visibleRowsByKey = new Map(
    [...sessionRowsByKey].filter(
      ([key, row]) =>
        (!grouped || sessionMatchesArchivedFilter(row, host.sessionsStatusFilter)) &&
        (!host.sessionInvolvingMeFilterActive || rowsByKey.has(key)),
    ),
  );
  if (
    lineageRoot &&
    isMainSession(lineageRoot.key) &&
    areUiSessionKeysEquivalent(lineageRoot.key, route.sessionKey) &&
    ![...visibleRowsByKey.keys()].some((key) => areUiSessionKeysEquivalent(key, lineageRoot.key))
  ) {
    visibleRowsByKey.set(lineageRoot.key, lineageRoot);
  }
  if (grouped) {
    for (const row of [...scopedRootRows, ...(selectedFallback ? [selectedFallback] : [])]) {
      visibleRowsByKey.set(row.key, row);
    }
  }
  const reachableKeys = grouped
    ? new Set(
        [
          ...rowsByKey.keys(),
          ...scopedRootRows.map((row) => row.key),
          ...(selectedFallback ? [selectedFallback.key] : []),
          ...(lineageRoot && areUiSessionKeysEquivalent(lineageRoot.key, route.sessionKey)
            ? [lineageRoot.key]
            : []),
        ].map(normalizeDefaultMainSessionAliasForUi),
      )
    : null;
  const childKeysByParent = collectSidebarSessionChildKeys(visibleRowsByKey, mainSessionKeys);
  if (grouped || host.sessionInvolvingMeFilterActive) {
    for (const [key, children] of childKeysByParent) {
      const visible = children.filter(
        (child) =>
          visibleRowsByKey.has(child) ||
          (!host.sessionInvolvingMeFilterActive && !sessionRowsByKey.has(child)),
      );
      if (visible.length !== children.length) {
        childKeysByParent.set(key, visible);
      }
    }
  }
  if (reachableKeys) {
    for (const key of reachableKeys) {
      for (const child of childKeysByParent.get(key) ?? []) {
        reachableKeys.add(normalizeDefaultMainSessionAliasForUi(child));
      }
    }
  }
  const sessionCandidateRows = [...visibleRowsByKey.values()].filter(
    (row) =>
      !isSubagentSessionKey(row.key) &&
      !isMainSession(row.key) &&
      inScope(row) &&
      (!reachableKeys || reachableKeys.has(normalizeDefaultMainSessionAliasForUi(row.key))),
  );
  const categorizedChildRows = collectCategorizedChildRootRows({
    rows: sessionCandidateRows,
    scopedRoots: scopedRootRows,
    visibilityOptions,
  });
  scopedRootRows.push(...categorizedChildRows);
  const scopedRootKeys = new Set(scopedRootRows.map((row) => row.key));
  const promotedRows = collectPromotedMainChildRows({
    rows: sessionCandidateRows,
    childKeysByParent,
    archivedFilter: host.sessionsStatusFilter,
    mainSessionKeys,
    scopedRootKeys,
    showCron: host.sessionsShowCron,
    showSystem: host.sessionsShowSystem,
  });
  for (const row of promotedRows) {
    if (!scopedRootKeys.has(row.key)) {
      scopedRootKeys.add(row.key);
      scopedRootRows.push(row);
    }
  }
  const resorted = promotedRows.length > 0 || categorizedChildRows.length > 0;
  const roots = (resorted ? scopedRootRows.toSorted(compareSessions) : scopedRootRows).filter(
    (row) => !grouped || visibleRowsByKey.has(row.key),
  );
  // Navigation prepends an unlisted active row as a copy, and the lineage root is appended;
  // neither slot is placed by the comparator.
  const head = navigationState.visibleSessionRows[0];
  const sortedFrom =
    !resorted &&
    usesNavigationOrder &&
    head &&
    rowsByKey.get(head.key) !== head &&
    roots[0]?.key === head.key
      ? 1
      : 0;
  const sortedTo =
    !resorted && lineagePushed && roots.at(-1) === lineageRoot ? roots.length - 1 : roots.length;
  return {
    roots,
    rowsByKey: visibleRowsByKey,
    childKeysByParent,
    isChildSessionVisible,
    liveHiddenState,
    mainSessionKeys,
    selectedFallback:
      selectedFallback &&
      !isSubagentSessionKey(selectedFallback.key) &&
      (!grouped || visibleRowsByKey.has(selectedFallback.key))
        ? selectedFallback
        : undefined,
    sortedFrom,
    sortedTo: Math.max(sortedFrom, sortedTo),
  };
}

export type SidebarHomeSession = SidebarRecentSession & {
  metadataVisible: boolean;
};

type ReferenceHost = Pick<
  AgentSessionRowsHost,
  | "effectiveSessionsGrouping"
  | "sessionDataContext"
  | "sessionData"
  | "gatewayTimeForSavedPin"
  | "sessionsStatusFilter"
  | "sessionsShowSystem"
  | "selectedAgentMainSessionKey"
>;

function prepareReferenceScope(
  host: ReferenceHost,
  agentId: string,
  result: SessionsListResult | null,
  involvingMe: boolean,
  mainSessionKeys: ReadonlySet<string>,
) {
  const sourceRows = result?.sessions ?? [];
  const now = Date.now();
  const visibility = projectSidebarAgentVisibility(
    host,
    agentId,
    involvingMe ? sourceRows.filter((row) => !row.hiddenFromInvolvingMe) : sourceRows,
  );
  // Under Involving me, membership comes only from the roster and the owner's
  // accepted filtered child results; lineage rows in the shared map stay out.
  const involved = involvingMe ? host.sessionData.involvedChildRowsByParent : {};
  const rosterKeys = involvingMe
    ? new Set(visibility.rows.filter((row) => !row.hiddenFromInvolvingMe).map((row) => row.key))
    : null;
  const involvedKeys = rosterKeys
    ? new Set([
        ...rosterKeys,
        ...Object.values(involved)
          .flat()
          .filter((row) => !row.hiddenFromInvolvingMe)
          .map((row) => row.key),
      ])
    : null;
  // Accepted rows outlive a filter reset, so they also back the tree's rows.
  const childRowsByParent = { ...visibility.childSessionRowsByParent };
  for (const [parentKey, rows] of Object.entries(involved)) {
    const current = childRowsByParent[parentKey] ?? [];
    const currentKeys = new Set(current.map((row) => row.key));
    const retained = rows.filter((row) => !currentKeys.has(row.key));
    if (retained.length) {
      childRowsByParent[parentKey] = [...current, ...retained];
    }
  }
  const rowsByKey = collectSidebarSessionRowsByKey({
    rows: visibility.rows,
    childRowsByParent,
  });
  let until = Infinity;
  // Retained Involving me rows can outlive the shared map, so their deadlines count too.
  for (const rows of [
    sourceRows,
    ...Object.values(host.sessionData.childSessionRowsByParent),
    ...Object.values(involved),
  ]) {
    for (const row of rows) {
      for (const deadline of [row.snoozedUntil, row.agentStatus?.expiresAt]) {
        if (deadline !== undefined && deadline > now) {
          until = Math.min(until, deadline);
        }
      }
    }
  }
  let childKeysByParent: ReturnType<typeof collectSidebarSessionChildKeys> | undefined;
  return {
    until,
    visibility,
    rosterKeys,
    involvedKeys,
    rowsByKey,
    childKeys: () =>
      (childKeysByParent ??= collectSidebarSessionChildKeys(rowsByKey, mainSessionKeys)),
  };
}

export type SidebarReferenceMemo = SidebarProjectionMemo<ReturnType<typeof prepareReferenceScope>>;
/** Reference scopes for one sidebar rows generation, keyed by agent id. */
export type SidebarReferenceMemos = Map<string, SidebarReferenceMemo>;

export function sidebarReferenceScope(
  host: ReferenceHost,
  agentId: string,
  result: SessionsListResult | null | undefined,
  referenceMemo?: SidebarReferenceMemo,
  involvingMe = false,
  mainSessionKeys: ReadonlySet<string> = new Set([host.selectedAgentMainSessionKey(agentId)]),
) {
  const roster = result !== undefined ? result : host.sessionData.resultForAgent(agentId);
  const prepare = () => prepareReferenceScope(host, agentId, roster, involvingMe, mainSessionKeys);
  return referenceMemo
    ? referenceMemo.read(
        () => [
          agentId,
          roster,
          involvingMe,
          host.sessionData.childSessionRowsByParent,
          involvingMe && host.sessionData.involvedChildRowsByParent,
          ...mainSessionKeys,
        ],
        prepare,
        undefined,
        (cached) => Date.now() < cached.until,
      )
    : prepare();
}

export function projectSidebarSessionReference({
  host,
  row,
  agentId,
  result,
  navigationState,
  resolveAttention,
  mainSessionKeys = new Set([host.selectedAgentMainSessionKey(agentId)]),
  involvingMe = false,
  referenceMemo,
  ownerId,
}: {
  host: ReferenceHost;
  row: GatewaySessionRow;
  agentId: string;
  result?: SessionsListResult | null;
  navigationState: SidebarSessionNavigationState;
  resolveAttention: Parameters<typeof projectSessionTree>[0]["resolveAttention"];
  mainSessionKeys?: ReadonlySet<string>;
  involvingMe?: boolean;
  referenceMemo?: SidebarReferenceMemo;
  ownerId?: string | null;
}) {
  const scope = sidebarReferenceScope(
    host,
    agentId,
    result,
    referenceMemo,
    involvingMe,
    mainSessionKeys,
  );
  const { visibility, rosterKeys, involvedKeys } = scope;
  const scopedRow = { ...row, agentId, sidebarRoot: true };
  const own = navigationState.toSidebarSession({ ...row, agentId });
  const listed = scope.rowsByKey.get(row.key);
  const listedChildren = listed?.childSessions;
  const sharedLinks =
    row.archived === true ||
    (listed?.sidebarMoves === row.sidebarMoves &&
      (listedChildren === row.childSessions ||
        ((listedChildren?.length ?? 0) === (row.childSessions?.length ?? 0) &&
          (row.childSessions ?? []).every((key, index) => key === listedChildren?.[index]))));
  const rowsByKey = sharedLinks
    ? scope.rowsByKey
    : new Map(scope.rowsByKey).set(row.key, scopedRow);
  const involvementParentKeys = new Set<string>();
  const projected = projectSessionTree({
    roots: [scopedRow],
    grouping: host.effectiveSessionsGrouping(),
    mainSessionKeys,
    rowsByKey,
    childKeysByParent: row.archived ? undefined : sharedLinks ? scope.childKeys() : undefined,
    loadingChildKeys: sidebarInitialChildLoading(host.sessionData),
    isChildSessionVisible: (parent, key, child) => {
      if (key === row.key) {
        return false;
      }
      if (rosterKeys && !rosterKeys.has(key)) {
        // Membership outside the roster comes from the parent's filtered child
        // query, so the parent stays observed even while collapsed.
        involvementParentKeys.add(parent);
      }
      // A link stays uncounted until the Gateway admits it.
      return (
        (!involvedKeys || involvedKeys.has(key)) &&
        visibility.isChildSessionVisible(parent, key, child)
      );
    },
    resolveAttention,
    toSidebarSession: (session, isChild) =>
      isChild ? navigationState.toSidebarSession(session, true) : own,
  })[0]!;
  const data = host.sessionData;
  const tree = involvementParentKeys.size
    ? {
        ...projected,
        involvementParentKeys: [...involvementParentKeys],
        // The branch is settled only once every observed parent has a filtered read.
        loadingChildren:
          projected.loadingChildren ||
          [...involvementParentKeys].some(
            (key) =>
              !data.loadedChildSessionKeys.has(key) && !data.childSessionErrorsByParent.has(key),
          ),
      }
    : projected;
  const session = ownerId
    ? applySidebarSessionOwnerFilter({
        projected: [tree],
        ownerFacet: [],
        selectedOwnerId: ownerId,
      }).rows[0]!
    : tree;
  return {
    session,
    own,
    visibility,
    getRow: (key: string) => (key === row.key ? scopedRow : rowsByKey.get(key)),
  };
}

export function projectSidebarHomeSession({
  host,
  row,
  agentId,
  result,
  navigationState,
  resolveAttention,
}: {
  host: AgentSessionRowsHost & { readonly sessionOwnerFilterId: string | null };
  row: GatewaySessionRow;
  agentId: string;
  result?: SessionsListResult | null;
  navigationState: SidebarSessionNavigationState;
  resolveAttention: Parameters<typeof projectSessionTree>[0]["resolveAttention"];
}): SidebarHomeSession {
  const {
    session: home,
    own,
    visibility,
  } = projectSidebarSessionReference({
    host,
    row,
    agentId,
    result,
    navigationState,
    resolveAttention,
    mainSessionKeys: new Set([row.key, host.selectedAgentMainSessionKey(agentId)]),
  });
  if (result === undefined) {
    return { ...home, metadataVisible: true };
  }
  const metadataVisible =
    row.kind !== "unknown" &&
    sessionMatchesArchivedFilter(row, host.sessionsStatusFilter) &&
    !visibility.isSessionHidden(row) &&
    (!host.sessionInvolvingMeFilterActive ||
      result?.sessions.some((candidate) => areUiSessionKeysEquivalent(candidate.key, row.key)) ===
        true) &&
    applySidebarSessionOwnerFilter({
      projected: [own],
      ownerFacet: result?.owners,
      selectedOwnerId: host.sessionOwnerFilterId,
      self: host.sessionDataContext?.gateway.snapshot.selfUser,
    }).rows.length > 0;
  return {
    ...home,
    ...home.subagentSummary,
    metadataVisible,
    icon: undefined,
    channelAvatarUrl: undefined,
    owner: undefined,
    archivedBy: undefined,
    attention: summarizeSidebarSessionAttention([
      own.attention,
      home.subagentSummary?.attention ?? SIDEBAR_SESSION_NO_ATTENTION,
    ]),
    workspaceConflictCount:
      (own.workspaceConflictCount ?? 0) + (home.subagentSummary?.workspaceConflictCount ?? 0) ||
      undefined,
  };
}
