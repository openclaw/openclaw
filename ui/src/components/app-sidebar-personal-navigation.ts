import { parseSidebarSessionReference } from "../../../packages/gateway-protocol/src/schema/ui-navigation-preferences.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import type { SidebarNavigationView } from "../app-navigation.ts";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { resolveGatewayReadRetryDelayMs } from "../lib/gateway-availability.ts";
import { isRetryableGatewayReadError } from "../lib/gateway-errors.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import { sessionMatchesVisibleSessionScope } from "../lib/sessions/navigation.ts";
import type { SessionConnectionScope } from "../lib/sessions/session-capability.ts";
import { areUiSessionKeysEquivalent, isPinnableUiSessionRow } from "../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../lib/sessions/session-row-reconcile.ts";
import {
  projectSidebarSessionReference,
  sidebarReferenceScope,
  sidebarSessionVisibilityOptions,
  type SidebarReferenceMemos,
} from "./app-sidebar-agent-session-rows.ts";
import {
  buildReconciledSidebarZone,
  distinctSidebarSessionRows,
  findSidebarSessionRow,
} from "./app-sidebar-session-navigation-logic.ts";
import type { SidebarSessionNavigationState } from "./app-sidebar-session-navigation-logic.ts";
import {
  applySidebarSessionOwnerFilter,
  filterPinnedSessionChildrenByOwner,
  matchesSidebarSessionOwner,
} from "./app-sidebar-session-ownership.ts";
import type { projectSessionTree } from "./app-sidebar-session-tree.ts";
import {
  sidebarPinnedSessionRows,
  type SidebarRecentSession,
  type SidebarPinZone,
  type SidebarSavedPinTime,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";
import type { SessionOwnerFilter } from "./session-owner-filter.ts";
import type { ContextualSidebar } from "./sidebar-context-state.ts";
import { sidebarInitialChildLoading, SidebarProjectionMemo } from "./sidebar-projection-cache.ts";
import type { SidebarSnapshotModel } from "./sidebar-snapshot-model.ts";

type PersonalNavigationHost = {
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  readonly sessionData: SessionDataOwner;
  readonly pinnedSessions: ReturnType<typeof createSidebarPinnedSessions>;
  isSessionChildrenExpanded(session: SidebarRecentSession): boolean;
  isSessionChildrenFullyShown(key: string): boolean;
  readonly sidebarSnapshot: SidebarSnapshotModel | null;
  readonly sidebarPluginSnapshot: Pick<SidebarSnapshotModel, "entries" | "plugins"> | null;
  readonly sidebarEntries: readonly string[];
  readonly sessionOwnerFilterId: string | null;
  readonly sessionsStatusFilter: SidebarSessionStatusFilter;
  readonly sessionsShowSystem: boolean;
  readonly sessionsShowCron: boolean;
  readonly gatewayTimeForSavedPin: SidebarSavedPinTime;
  readonly gatewayPinTime?: number;
  readonly sessionInvolvingMeFilterActive: boolean;
  readonly sidebarAgentsMode: "chip" | "roster";
  expandedAgentId(): string;
  selectedAgentMainSessionKey(agentId?: string): string;
  readonly resolveSessionAttention: Parameters<typeof projectSessionTree>[0]["resolveAttention"];
  readonly sessionDataContext:
    | Pick<
        ApplicationContext,
        "agents" | "sessions" | "gateway" | "plugins" | "connectionBootstrap"
      >
    | undefined;
  sessionNavigationAgentId(row: Pick<GatewaySessionRow, "key" | "agentId">): string;
  getSessionNavigationState(): SidebarSessionNavigationState;
  pluginNavigation(): Parameters<typeof buildReconciledSidebarZone>[0]["pluginNavigation"];
};

type PinProjectionOptions = {
  inputs: (row: GatewaySessionRow) => readonly unknown[];
  until: (row: GatewaySessionRow) => number;
};

export function savedSessionReferences(entries: readonly string[]): Set<string> {
  const pins = new Set<string>();
  for (const value of entries) {
    const key = parseSidebarSessionReference(value);
    if (key) {
      pins.add(key);
    }
  }
  return pins;
}

function pinBackingRow(
  host: {
    getSessionNavigationState(): SidebarSessionNavigationState;
    sessionData: Pick<SessionDataOwner, "sessionResultsByAgent">;
  },
  key: string,
  navigationState = host.getSessionNavigationState(),
) {
  return findSidebarSessionRow({
    sessionKey: key,
    navigationState,
    sessionResultsByAgent: host.sessionData.sessionResultsByAgent,
    backingOnly: true,
  });
}

export function createSidebarPinnedSessions(
  host: Pick<
    PersonalNavigationHost,
    | "sessionDataContext"
    | "getSessionNavigationState"
    | "sidebarEntries"
    | "sessionNavigationAgentId"
    | "sessionInvolvingMeFilterActive"
  > & {
    readonly isConnected: boolean;
    readonly sessionData: Pick<
      SessionDataOwner,
      "requestSessionDataUpdate" | "sessionResultsByAgent"
    >;
  },
) {
  let source: ApplicationContext["sessions"] | undefined;
  let scope: SessionConnectionScope | null = null;
  type Read = {
    observation?: ReturnType<ApplicationContext["sessions"]["observeRow"]>;
    settled: boolean;
    retryTimer?: ReturnType<typeof globalThis.setTimeout>;
  };
  const reads = new Map<string, Read | "invalidated">();
  const projections = new Map<
    string,
    { source: SidebarProjectionMemo<SidebarRecentSession>; until: number }
  >();
  let projectionScope: SidebarReferenceMemos | undefined;
  const seeds = new Map<string, () => SidebarRecentSession>();
  function retire(key: string, keepSeed = false) {
    const read = reads.get(key);
    if (read && read !== "invalidated") {
      globalThis.clearTimeout(read.retryTimer);
      read.observation?.dispose();
    }
    reads.delete(key);
    projections.delete(key);
    if (!keepSeed) {
      seeds.delete(key);
    }
  }
  function dispose() {
    for (const key of reads.keys()) {
      retire(key);
    }
    seeds.clear();
    projections.clear();
    projectionScope = undefined;
    source = undefined;
    scope = null;
  }
  function synchronizeSource() {
    const nextSource = host.sessionDataContext?.sessions;
    if (nextSource !== source || !scope || !nextSource?.isConnectionScopeCurrent(scope)) {
      dispose();
      source = nextSource;
      scope = source?.captureConnectionScope() ?? null;
    }
    return source;
  }
  function synchronize() {
    synchronizeSource();
    const pins = savedSessionReferences(host.sidebarEntries);
    for (const key of reads.keys()) {
      if (!pins.has(key)) {
        retire(key);
      }
    }
    for (const key of projections.keys()) {
      if (!pins.has(key)) {
        projections.delete(key);
      }
    }
    for (const key of seeds.keys()) {
      if (!pins.has(key)) {
        seeds.delete(key);
      }
    }
    return source;
  }
  function seed(snapshot: readonly SidebarRecentSession[]): void {
    synchronizeSource();
    if (!scope) {
      return;
    }
    for (const row of snapshot) {
      const read = reads.get(row.key);
      if (!seeds.has(row.key) || (read !== "invalidated" && read?.observation?.row)) {
        seeds.set(row.key, () => row);
      }
    }
  }
  function readReference(key: string): Read | undefined {
    const context = host.sessionDataContext;
    const currentSource = synchronizeSource();
    const currentScope = scope;
    if (!host.isConnected || !currentSource || !currentScope || !context) {
      return undefined;
    }
    let read = reads.get(key);
    if (!read || read === "invalidated") {
      const refresh = read === "invalidated";
      const owned: Read = { settled: false };
      read = owned;
      reads.set(key, owned);
      const current = () =>
        reads.get(key) === owned &&
        source === currentSource &&
        host.sessionDataContext === context &&
        scope === currentScope &&
        currentSource.isConnectionScopeCurrent(currentScope);
      const publish = () => {
        if (!current()) {
          return;
        }
        if (owned.observation?.isCurrent() === false) {
          invalidate();
        } else if (host.isConnected) {
          host.sessionData.requestSessionDataUpdate();
        }
      };
      const invalidate = () => {
        if (!current()) {
          return;
        }
        retire(key, Boolean(owned.observation?.row));
        reads.set(key, "invalidated");
        if (host.isConnected) {
          host.sessionData.requestSessionDataUpdate();
        }
      };
      const describe = async () => {
        await Promise.resolve();
        if (!current()) {
          return;
        }
        if (!host.isConnected || pinBackingRow(host, key)) {
          retire(key, true);
          if (refresh) {
            reads.set(key, "invalidated");
          }
          return;
        }
        owned.observation ??= currentSource.observeRow(
          { key, agentId: host.sessionNavigationAgentId({ key }) },
          publish,
          {
            onInvalidate: invalidate,
            onEvent: (event, result) => {
              if (
                !result.generationRejected &&
                event.event === "sessions.changed" &&
                !readSessionChangedEvent(event.payload)
              ) {
                invalidate();
              }
            },
          },
        );
        const reconcile = owned.observation.captureReconcile();
        const accept = (row?: GatewaySessionRow | null) => {
          if (!current()) {
            return;
          }
          owned.settled = true;
          if (!row) {
            seeds.delete(key);
          }
          reconcile(row ?? undefined);
          publish();
        };
        const description = refresh
          ? currentSource.describe({ key }, { refresh: true })
          : currentSource.describe({ key });
        await description.then(
          (result) => accept(result.session),
          (error: unknown) => {
            accept();
            if (
              current() &&
              owned.retryTimer === undefined &&
              isRetryableGatewayReadError(error, "sessions.describe")
            ) {
              owned.retryTimer = globalThis.setTimeout(
                enqueue,
                resolveGatewayReadRetryDelayMs(error),
              );
            }
          },
        );
      };
      const enqueue = () =>
        void context.connectionBootstrap.run(describe, describe, { background: true });
      enqueue();
    }
    return read;
  }
  function beginProjection(next: SidebarReferenceMemos) {
    synchronizeSource();
    if (projectionScope !== next) {
      projectionScope = next;
      projections.clear();
    }
  }
  function projectRow(
    key: string,
    row: GatewaySessionRow,
    project: (row: GatewaySessionRow) => SidebarRecentSession,
    options: PinProjectionOptions,
  ): SidebarRecentSession {
    let view = projections.get(key);
    if (!view) {
      view = { source: new SidebarProjectionMemo(), until: Infinity };
      projections.set(key, view);
    }
    return view.source.read(
      () => [row, ...options.inputs(row)],
      () => {
        view.until = options.until(row);
        return project(row);
      },
      undefined,
      () => Date.now() < view.until,
    );
  }
  function get(
    key: string,
    project: (row: GatewaySessionRow) => SidebarRecentSession,
    projection?: PinProjectionOptions,
  ): SidebarRecentSession | undefined {
    const read = readReference(key);
    if (!read) {
      return undefined;
    }
    const row = read.observation?.row;
    if (row) {
      if (!projection) {
        projections.delete(key);
        return project(row);
      }
      return projectRow(key, row, project, projection);
    }
    const retained = read.settled ? undefined : seeds.get(key)?.();
    return retained && host.sessionInvolvingMeFilterActive
      ? {
          ...retained,
          children: [],
          childSessionKeys: [],
          childLoadParentKeys: [],
          loadingChildren: true,
        }
      : retained;
  }

  function observedRow(key: string) {
    synchronizeSource();
    const read = reads.get(key);
    return read && read !== "invalidated" ? (read.observation?.row ?? undefined) : undefined;
  }
  return {
    synchronize,
    seed,
    get,
    project: projectRow,
    beginProjection,
    observedRow,
    dispose,
  };
}

function resolvePinnedSession(
  host: PersonalNavigationHost,
  key: string,
  navigationState: SidebarSessionNavigationState,
  rosterResult: SessionsListResult | null | undefined,
  referenceMemos: SidebarReferenceMemos,
) {
  const involvingMe = host.sessionInvolvingMeFilterActive;
  const agentIdOf = (row: Pick<GatewaySessionRow, "key" | "agentId">) =>
    host.sessionNavigationAgentId(row);
  const resultFor = (agentId: string) =>
    rosterResult === undefined ? host.sessionData.resultForAgent(agentId) : rosterResult;
  // One memo per agent: pins on different agents must not evict each other's scope.
  const memoFor = (agentId: string) => {
    let memo = referenceMemos.get(agentId);
    if (!memo) {
      memo = new SidebarProjectionMemo();
      referenceMemos.set(agentId, memo);
    }
    return memo;
  };
  const resolved =
    (involvingMe
      ? resultFor(agentIdOf({ key }))?.sessions.find((candidate) => candidate.key === key)
      : undefined) ?? pinBackingRow(host, key, navigationState);
  const project = (row: GatewaySessionRow) => {
    const agentId = agentIdOf(row);
    if (
      !isPinnableUiSessionRow(row) ||
      areUiSessionKeysEquivalent(key, host.selectedAgentMainSessionKey(agentId))
    ) {
      return navigationState.toSidebarSession(involvingMe ? { ...row, childSessions: [] } : row);
    }
    const projected = projectSidebarSessionReference({
      host,
      row,
      agentId,
      navigationState,
      resolveAttention: host.resolveSessionAttention,
      referenceMemo: memoFor(agentId),
      involvingMe,
      result: resultFor(agentId),
    });
    const session =
      !resolved &&
      !projected.visibility.isSessionHidden(row) &&
      sessionMatchesVisibleSessionScope(row, sidebarSessionVisibilityOptions(host, agentId))
        ? { ...projected.session, offPageRoot: true }
        : projected.session;
    return filterPinnedSessionChildrenByOwner(session, host.sessionOwnerFilterId);
  };
  const data = host.sessionData;
  const projection: PinProjectionOptions = {
    inputs: (row) => {
      const agentId = agentIdOf(row);
      return [
        memoFor(agentId),
        resultFor(agentId),
        involvingMe,
        Boolean(resolved),
        host.sidebarEntries,
        host.sessionOwnerFilterId,
        host.gatewayPinTime,
        data.childSessionRowsByParent,
        involvingMe && data.involvedChildRowsByParent,
        sidebarInitialChildLoading(data),
        data.loadedChildSessionKeys,
        data.childSessionErrorsByParent,
        host.resolveSessionAttention,
      ];
    },
    until: (root) => {
      const now = Date.now();
      const agentId = agentIdOf(root);
      let until = sidebarReferenceScope(
        host,
        agentId,
        resultFor(agentId),
        memoFor(agentId),
        involvingMe,
      ).until;
      for (const deadline of [root.snoozedUntil, root.agentStatus?.expiresAt]) {
        if (deadline !== undefined && deadline > now) {
          until = Math.min(until, deadline);
        }
      }
      return until;
    },
  };
  return resolved
    ? host.pinnedSessions.project(key, resolved, project, projection)
    : host.pinnedSessions.get(key, project, projection);
}

function personalSessionMatchesAgent(host: PersonalNavigationHost, key: string): boolean {
  return (
    host.sidebarAgentsMode === "roster" ||
    host.sessionNavigationAgentId({ key }) === host.expandedAgentId()
  );
}

export function personalSidebarZone(
  host: PersonalNavigationHost,
  rows: SidebarRecentSession[],
  rosterResult: SessionsListResult | null | undefined,
  referenceMemos: SidebarReferenceMemos = new Map(),
  savedKeys: ReadonlySet<string> = savedSessionReferences(host.sidebarEntries),
) {
  host.pinnedSessions.beginProjection(referenceMemos);
  let navigationState: SidebarSessionNavigationState | undefined;
  const sessionRows = new Map<string, SidebarRecentSession>();
  for (const row of rows) {
    sessionRows.set(row.key, row);
  }
  const pins: SidebarRecentSession[] = [];
  for (const key of savedKeys) {
    if (host.sessionDataContext?.sessions.deletionState(key)) {
      continue;
    }
    navigationState ??= host.getSessionNavigationState();
    const projected =
      host.sessionInvolvingMeFilterActive || navigationState.routeOnlyRow?.key === key
        ? undefined
        : sessionRows.get(key);
    const row =
      projected ?? resolvePinnedSession(host, key, navigationState, rosterResult, referenceMemos);
    if (row) {
      pins.push(row);
    }
  }
  if (pins.length) {
    host.pinnedSessions.seed(pins);
    for (const pin of pins) {
      sessionRows.set(pin.key, pin);
    }
  }
  const zone = buildReconciledSidebarZone({
    sidebarEntries: host.sidebarEntries,
    sessionRows,
    pluginNavigation: host.pluginNavigation(),
    pluginTabs: host.sessionDataContext?.gateway.snapshot.hello?.controlUiTabs,
    pendingPlugins:
      host.sessionDataContext?.plugins.registryStatus !== "complete"
        ? host.sidebarPluginSnapshot
        : null,
  });
  const ownerId = host.sessionOwnerFilterId;
  const context = host.sessionDataContext;
  const self = ownerId && context ? gatewayPresentationScope(context.gateway).displayUser : null;
  const profileId = ownerId === self?.id ? self.id : undefined;
  zone.entries = zone.entries.filter(
    (entry) =>
      entry.type !== "session" ||
      entry.rail ||
      (personalSessionMatchesAgent(host, entry.key) &&
        (!ownerId ||
          matchesSidebarSessionOwner(zone.sessionRows.get(entry.key), ownerId, profileId))),
  );
  return zone;
}

// A pure function of the node, so one entry per node serves every caller; reused tree
// nodes keep their unpinned copies, and only rebuilt nodes are copied again.
const unpinnedSessionRows = new WeakMap<SidebarRecentSession, SidebarRecentSession>();

export function projectUnpinnedSessionRows(
  rows: readonly SidebarRecentSession[],
): SidebarRecentSession[] {
  return rows.map((row) => {
    let unpinned = unpinnedSessionRows.get(row);
    if (!unpinned) {
      unpinned = { ...row, pinned: false, children: projectUnpinnedSessionRows(row.children) };
      unpinnedSessionRows.set(row, unpinned);
    }
    return unpinned;
  });
}

export function personalSidebarOwnerFilterId(
  host: PersonalNavigationHost & {
    readonly sessionOwnerFilter: SessionOwnerFilter;
  },
): string | null {
  if (host.sidebarSnapshot) {
    return host.sidebarSnapshot.ownerId;
  }
  const agentId = host.sidebarAgentsMode === "roster" ? "*" : host.expandedAgentId();
  const hasMultipleOwners = host.sessionOwnerFilter.hasMultipleOwners(agentId);
  const ownerId = host.sessionOwnerFilter.read().ownerId;
  const context = host.sessionDataContext;
  return ownerId ===
    (context ? gatewayPresentationScope(context.gateway).displayUser?.id : undefined) &&
    context?.gateway.snapshot.hello?.policy?.hasMultipleSessionSharingIdentities === false &&
    !hasMultipleOwners
    ? null
    : ownerId;
}

export function personalSidebarOwnerProjection(
  host: PersonalNavigationHost,
  projected: SidebarRecentSession[],
  ownerFacet: SessionsListResult["owners"],
) {
  const context = host.sessionDataContext;
  const self = context ? gatewayPresentationScope(context.gateway).displayUser : null;
  const selectedOwnerId = host.sessionOwnerFilterId;
  return applySidebarSessionOwnerFilter({
    projected,
    ownerFacet,
    selectedOwnerId,
    selectedProfileId: selectedOwnerId === self?.id ? self.id : undefined,
    self,
  });
}

export function sidebarVisibleRowsInOrder(
  zone: SidebarPinZone,
  visibleRows: SidebarRecentSession[],
  host: {
    readonly collapsedSessionSections: ReadonlySet<string>;
    readonly gatewayPinTime?: number;
    readonly sessionDataContext?: {
      sessions: Pick<ApplicationContext["sessions"], "archiveVisibility">;
    };
  },
): SidebarRecentSession[] {
  const pins = host.collapsedSessionSections.has("pinned")
    ? []
    : sidebarPinnedSessionRows(
        zone,
        (key) => host.sessionDataContext?.sessions.archiveVisibility(key),
        host.gatewayPinTime,
      );
  return [...pins, ...visibleRows];
}

/**
 * Move selection to the neighboring session in the loaded tree, wrapping at
 * the ends. Filters, collapsed sections and ordering stay owned by the
 * sidebar: the walker only sees the rows the tree currently shows.
 */
export function selectAdjacentSidebarSession(
  host: {
    readonly navigationView: SidebarNavigationView;
    readonly contextualSidebar: ContextualSidebar | undefined;
    readonly sidebarSnapshot: SidebarSnapshotModel | null;
    readonly sessionKey: string;
    selectSession(key: string, agentId?: string, row?: SidebarRecentSession): void;
  },
  direction: -1 | 1,
  visibleTree: () => SidebarRecentSession[],
): boolean {
  if (host.navigationView !== "sessions" || host.contextualSidebar || host.sidebarSnapshot) {
    return false;
  }
  const rows = distinctSidebarSessionRows(visibleTree());
  const index = rows.findIndex((row) => row.key === host.sessionKey);
  if (index < 0 || rows.length < 2) {
    return false;
  }
  const row = rows[(index + direction + rows.length) % rows.length];
  if (!row) {
    return false;
  }
  host.selectSession(row.key, undefined, row);
  return true;
}
