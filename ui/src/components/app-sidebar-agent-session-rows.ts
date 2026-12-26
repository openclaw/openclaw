import { isCronRunSessionKey } from "../../../src/sessions/session-key-utils.ts";
import { isSystemCreatedSessionRow } from "../../../src/shared/session-list-visibility.ts";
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
  type SidebarSessionNavigationState,
} from "./app-sidebar-session-navigation-logic.ts";
import { applySidebarSessionOwnerFilter } from "./app-sidebar-session-ownership.ts";
import {
  collectPromotedMainChildRows,
  collectSidebarSessionChildKeys,
} from "./app-sidebar-session-parent.ts";
import {
  projectSessionTree,
  type SidebarRowsChange,
  type SidebarSessionTree,
} from "./app-sidebar-session-tree.ts";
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
  readonly gatewayPinTime?: number;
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
 * membership. A change to one of them rebuilds the structure unless the row keeps its place
 * (see SidebarAgentRowsStructure). Order is not listed here:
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
  "categorizedChildSessions",
  "sidebarMoves",
  // isSystemCreatedSessionRow
  "createdVia",
  "createdActor",
  "createdSurface",
  "classification",
  "label",
  "displayName",
  "subject",
  // Archive and deletion state hold for one incarnation of a key.
  "sessionId",
] as const satisfies readonly (keyof GatewaySessionRow)[];

function sameFields(
  a: GatewaySessionRow,
  b: GatewaySessionRow,
  fields: readonly (keyof GatewaySessionRow)[],
) {
  return fields.every(
    (field) => a[field] === b[field] || sameSidebarPresentation(a[field] ?? null, b[field] ?? null),
  );
}

/** Structural fields whose value the pass reads only through a derived fact (see below). */
const SIDEBAR_DERIVED_FIELDS = new Set<keyof GatewaySessionRow>([
  "category",
  "label",
  "displayName",
  "subject",
]);
const SIDEBAR_PLACEMENT_FIELDS = SIDEBAR_STRUCTURAL_FIELDS.filter(
  (field) => !SIDEBAR_DERIVED_FIELDS.has(field),
);
const SIDEBAR_PARENT_FIELDS = [
  "parentSessionKey",
  "spawnedBy",
  "parentSessionId",
  "forkSource",
  "sidebarParentKey",
] as const satisfies readonly (keyof GatewaySessionRow)[];

type SidebarAgentRowsPlan = {
  roots: GatewaySessionRow[];
  rowsByKey: Map<string, GatewaySessionRow>;
  childKeysByParent: Map<string, string[]>;
  isChildSessionVisible: (parentKey: string, childKey: string, row?: GatewaySessionRow) => boolean;
  /** The Gateway time a saved pin's snooze is read against, or undefined for local time. */
  snoozeTime: SidebarSavedPinTime;
  mainSessionKeys: ReadonlySet<string>;
  selectedFallback: GatewaySessionRow | undefined;
  /** roots[sortedFrom, sortedTo) are placed by the comparator; the rest keep their slot. */
  sortedFrom: number;
  sortedTo: number;
};

type SidebarAgentRowsSources = readonly (readonly [string, readonly GatewaySessionRow[]])[];

/**
 * Snooze deadlines on both clocks. A snoozed row wakes when its clock reaches the earliest
 * deadline; any clock moving backward may snooze a woken row again, so both rebuild.
 */
type SidebarSnoozeClocks = {
  localAt: number;
  localUntil: number;
  gatewayAt: number | undefined;
  gatewayUntil: number;
};

function snoozeClocksHold(clocks: SidebarSnoozeClocks, gatewayTime: number | undefined) {
  const now = Date.now();
  return (
    now >= clocks.localAt &&
    now < clocks.localUntil &&
    (gatewayTime === clocks.gatewayAt ||
      (gatewayTime !== undefined &&
        clocks.gatewayAt !== undefined &&
        gatewayTime >= clocks.gatewayAt &&
        gatewayTime < clocks.gatewayUntil))
  );
}

/**
 * The structural pass of one sidebar rows owner. It is reused while the global inputs are
 * unchanged, the snooze clocks hold, and every source row keeps its membership and placement;
 * such rows are swapped in place, a root whose sort position changed moves alone, and a
 * removed childless root leaves alone. Any other change rebuilds once. Archive and deletion
 * state enter through the session owner's sidebar facts revision, a global input. Lifetime:
 * one per sidebar element, holding one plan and the source rows it was built from.
 */
export class SidebarAgentRowsStructure {
  #inputs: readonly unknown[] = [];
  #sources = new Map<
    string,
    { rows: readonly GatewaySessionRow[]; byKey: Map<string, GatewaySessionRow> }
  >();
  #plan: SidebarAgentRowsPlan | undefined;
  #childKeys: ReadonlySet<string> = new Set();
  #clocks: SidebarSnoozeClocks = {
    localAt: 0,
    localUntil: Infinity,
    gatewayAt: undefined,
    gatewayUntil: Infinity,
  };
  /** Bumped on every full structural pass and removal; memos of structural facts reset on a change. */
  revision = 0;
  /** Keys of every source row at the last full pass, less later removals. */
  keys: ReadonlySet<string> = new Set();

  read(
    inputs: readonly unknown[],
    sources: SidebarAgentRowsSources,
    compareSessions: (a: GatewaySessionRow, b: GatewaySessionRow) => number,
    build: () => SidebarAgentRowsPlan,
    gatewayTime?: number,
  ): { plan: SidebarAgentRowsPlan; change: SidebarRowsChange | undefined } {
    const plan = this.#plan;
    const delta =
      plan &&
      snoozeClocksHold(this.#clocks, gatewayTime) &&
      inputs.length === this.#inputs.length &&
      inputs.every((input, index) => Object.is(input, this.#inputs[index]))
        ? this.#delta(plan, sources)
        : undefined;
    if (plan && delta) {
      const { replaced, removed } = delta;
      const byKey = new Map<string, GatewaySessionRow>();
      for (const [previous, row] of replaced) {
        byKey.set(row.key, row);
        if (plan.rowsByKey.get(row.key) === previous) {
          plan.rowsByKey.set(row.key, row);
        }
        if (plan.selectedFallback === previous) {
          plan.selectedFallback = row;
        }
      }
      const { roots } = plan;
      let reordered = false;
      if (removed.size > 0) {
        removed.forEach((key) => plan.rowsByKey.delete(key));
        // One compaction pass, however many roots left.
        const { sortedFrom: from, sortedTo: to } = plan;
        let kept = 0;
        for (let index = 0; index < roots.length; index += 1) {
          const row = roots[index]!;
          if (removed.has(row.key)) {
            plan.sortedFrom -= index < from ? 1 : 0;
            plan.sortedTo -= index < to ? 1 : 0;
            reordered = true;
          } else {
            roots[kept++] = row;
          }
        }
        roots.length = kept;
      }
      // One pass over the roots; a single moved root is re-inserted and more re-sort once.
      const { sortedFrom, sortedTo } = plan;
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
      return { plan, change: { replaced: byKey, removed, reordered: reordered || moves > 0 } };
    }
    // Sampled before the build, so a snooze that expires during it still schedules a rebuild.
    const now = Date.now();
    const next = build();
    this.#inputs = inputs;
    this.#plan = next;
    this.#childKeys = new Set([...next.childKeysByParent.values()].flat());
    const clocks: SidebarSnoozeClocks = {
      localAt: now,
      localUntil: Infinity,
      gatewayAt: gatewayTime,
      gatewayUntil: Infinity,
    };
    this.revision += 1;
    this.#sources = new Map(
      sources.map(([slot, rows]) => {
        for (const row of rows) {
          if (row.snoozedUntil === undefined) {
            continue;
          }
          const pinTime = next.snoozeTime(row);
          if (pinTime === undefined) {
            if (row.snoozedUntil > now) {
              clocks.localUntil = Math.min(clocks.localUntil, row.snoozedUntil);
            }
          } else if (row.snoozedUntil > pinTime) {
            clocks.gatewayUntil = Math.min(clocks.gatewayUntil, row.snoozedUntil);
          }
        }
        return [slot, { rows, byKey: new Map(rows.map((row) => [row.key, row])) }];
      }),
    );
    this.#clocks = clocks;
    this.keys = new Set(
      Array.from(this.#sources.values(), (source) => [...source.byKey.keys()]).flat(),
    );
    retainUiSessionKeyMemos(this.keys);
    return { plan: next, change: undefined };
  }

  /**
   * Whether a structural field change leaves the row where it was: only fields read through
   * a derived fact changed, the fact holds (system-created rows stay hidden or shown), and a
   * category moved only on a visible root with no parent or children, where it changes the
   * section alone.
   */
  #keepsPlace(
    plan: SidebarAgentRowsPlan,
    previous: GatewaySessionRow,
    row: GatewaySessionRow,
    isRoot: (row: GatewaySessionRow) => boolean,
  ) {
    if (
      !sameFields(previous, row, SIDEBAR_PLACEMENT_FIELDS) ||
      isSystemCreatedSessionRow(previous) !== isSystemCreatedSessionRow(row)
    ) {
      return false;
    }
    return (
      sameFields(previous, row, ["category"]) ||
      (row.archived !== true &&
        !isSubagentSessionKey(row.key) &&
        SIDEBAR_PARENT_FIELDS.every((field) => row[field] === undefined) &&
        !row.childSessions?.length &&
        !this.#childKeys.has(row.key) &&
        !plan.childKeysByParent.get(normalizeDefaultMainSessionAliasForUi(row.key))?.length &&
        (!plan.rowsByKey.has(row.key) || isRoot(plan.rowsByKey.get(row.key)!)))
    );
  }

  /** Whether a source row may leave without a rebuild: a childless root, not a main row. */
  #removable(plan: SidebarAgentRowsPlan, row: GatewaySessionRow) {
    return (
      row !== plan.selectedFallback &&
      !isSubagentSessionKey(row.key) &&
      !plan.mainSessionKeys.has(normalizeDefaultMainSessionAliasForUi(row.key)) &&
      !this.#childKeys.has(row.key) &&
      !plan.childKeysByParent.get(normalizeDefaultMainSessionAliasForUi(row.key))?.length
    );
  }

  /**
   * Rows replaced and removed since the last read, or undefined after a membership,
   * placement or source change the plan cannot absorb.
   */
  #delta(plan: SidebarAgentRowsPlan, sources: SidebarAgentRowsSources) {
    if (sources.length !== this.#sources.size) {
      return undefined;
    }
    const replaced = new Map<GatewaySessionRow, GatewaySessionRow>();
    // Built once, on the first category move that needs it.
    let roots: ReadonlySet<GatewaySessionRow> | undefined;
    const isRoot = (row: GatewaySessionRow) => (roots ??= new Set(plan.roots)).has(row);
    const removed = new Set<string>();
    for (const [slot, rows] of sources) {
      const held = this.#sources.get(slot);
      if (!held || rows.length > held.rows.length) {
        return undefined;
      }
      if (held.rows === rows) {
        continue;
      }
      for (const row of rows) {
        const previous = held.byKey.get(row.key);
        if (
          !previous ||
          (previous !== row &&
            !sameFields(previous, row, SIDEBAR_STRUCTURAL_FIELDS) &&
            !this.#keepsPlace(plan, previous, row, isRoot))
        ) {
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
      if (rows.length < held.rows.length) {
        const present = new Set(rows.map((row) => row.key));
        for (const row of held.rows) {
          if (!present.has(row.key)) {
            if (!this.#removable(plan, row)) {
              return undefined;
            }
            removed.add(row.key);
            held.byKey.delete(row.key);
          }
        }
      }
      held.rows = rows;
    }
    // A row object shared by several sources that only some of them replaced: the build's
    // source precedence decides which copy wins, so rebuild instead of guessing. A key that
    // left one source but stays in another moved between them, which also rebuilds.
    for (const [, rows] of sources) {
      if (
        (replaced.size > 0 && rows.some((row) => replaced.has(row))) ||
        (removed.size > 0 && rows.some((row) => removed.has(row.key)))
      ) {
        return undefined;
      }
    }
    if (removed.size > 0) {
      const keys = new Set(this.keys);
      removed.forEach((key) => keys.delete(key));
      this.keys = keys;
      this.revision += 1;
      retainUiSessionKeyMemos(keys);
    }
    return { replaced, removed };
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
  structure: { cache: SidebarAgentRowsStructure; inputs: readonly unknown[] };
  /** Rebuilds only changed tree nodes while `inputs` (every global node input) are unchanged. */
  tree: { cache: SidebarSessionTree; inputs: readonly unknown[] };
};

export function projectSidebarAgentSessionRows(
  input: SidebarAgentSessionRowsInput,
): SidebarRecentSession[] {
  const { host, navigationState, selected, result, compareSessions, structure } = input;
  const grouped = result !== undefined;
  const lineageRoot = host.sessionData.activeSessionLineageRoot;
  const { plan, change } = structure.cache.read(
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
    host.gatewayPinTime,
  );
  const { selectedFallback } = plan;
  const treeParams = {
    pendingLineage: grouped ? undefined : host.sessionData.sidebarContinuation?.pendingLineage,
    previewRoot: grouped ? undefined : host.sessionDataContext?.sessions.sidebarRootPreview,
    mainSessionKeys: plan.mainSessionKeys,
    grouping: host.effectiveSessionsGrouping(),
    selectedAgentId: grouped || host.sessionData.sessionsAgentId === null ? null : selected,
    roots: plan.roots,
    rowsByKey: plan.rowsByKey,
    childKeysByParent: plan.childKeysByParent,
    loadingChildKeys: sidebarInitialChildLoading(host.sessionData),
    isChildSessionVisible: plan.isChildSessionVisible,
    compareSessions,
    resolveAttention: input.resolveAttention,
    toSidebarSession: navigationState.toSidebarSession,
  };
  const { tree } = input;
  const projected = [
    ...tree.cache.project(
      treeParams,
      [
        plan,
        treeParams.pendingLineage,
        treeParams.grouping,
        treeParams.selectedAgentId,
        treeParams.loadingChildKeys,
        treeParams.resolveAttention,
        ...tree.inputs,
      ],
      change,
    ),
  ];
  if (selectedFallback && !tree.cache.has(selectedFallback.key)) {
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
  const { childSessionRowsByParent, isSessionHidden, isChildSessionVisible, rows } = visibility;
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
    snoozeTime: host.gatewayTimeForSavedPin,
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
    selectedAgentId: host.sessionData.sessionsAgentId,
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
