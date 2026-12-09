import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { parseSidebarEntry } from "../app-navigation.ts";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { resolveGatewayReadRetryDelayMs } from "../lib/gateway-availability.ts";
import { isRetryableGatewayReadError } from "../lib/gateway-errors.ts";
import {
  childSessionListQuery,
  fetchChildSessionRows,
} from "../lib/sessions/child-session-data.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import { sessionMatchesVisibleSessionScope } from "../lib/sessions/navigation.ts";
import type { SessionConnectionScope } from "../lib/sessions/session-capability.ts";
import { areUiSessionKeysEquivalent, isPinnableUiSessionRow } from "../lib/sessions/session-key.ts";
import {
  isPersistedSessionRow,
  readSessionChangedEvent,
} from "../lib/sessions/session-row-reconcile.ts";
import {
  projectSidebarSessionReference,
  sidebarReferenceScope,
  sidebarSessionVisibilityOptions,
  type SidebarReferenceMemo,
} from "./app-sidebar-agent-session-rows.ts";
import {
  buildReconciledSidebarZone,
  findSidebarSessionRow,
  selectSidebarSessionRows,
} from "./app-sidebar-session-navigation-logic.ts";
import type { SidebarSessionNavigationState } from "./app-sidebar-session-navigation-logic.ts";
import {
  applySidebarSessionOwnerFilter,
  filterPinnedSessionChildrenByOwner,
  matchesSidebarSessionOwner,
} from "./app-sidebar-session-ownership.ts";
import type { SidebarSessionProjection } from "./app-sidebar-session-projection.ts";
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
import { sidebarInitialChildLoading, SidebarProjectionMemo } from "./sidebar-projection-cache.ts";
import type { SidebarSnapshotModel } from "./sidebar-snapshot-model.ts";

type PersonalNavigationHost = {
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  readonly sessionData: SessionDataOwner;
  readonly pinnedSessions: ReturnType<typeof createSidebarPinnedSessions>;
  readonly sessionProjection: Pick<SidebarSessionProjection, "visibleTree">;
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
  getRouteSessionKey(): string;
  getSessionNavigationState(): SidebarSessionNavigationState;
  pluginNavigation(): Parameters<typeof buildReconciledSidebarZone>[0]["pluginNavigation"];
};

type PinProjectionOptions = {
  inputs: (row: GatewaySessionRow) => readonly unknown[];
  until: (row: GatewaySessionRow) => number;
  navigation: SidebarSessionNavigationState;
};

/** One reference per key; a sidebar pin wins over a rail-only shortcut. */
export function savedSessionReferences(entries: readonly string[]): Map<string, boolean> {
  const pins = new Map<string, boolean>();
  for (const value of entries) {
    const entry = parseSidebarEntry(value);
    if (entry?.type === "session") {
      pins.set(entry.key, !entry.rail || pins.get(entry.key) === true);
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

/** Personal references observe the session owner; seeds only bridge presentation. */
export function createSidebarPinnedSessions(
  host: Pick<
    PersonalNavigationHost,
    | "sessionDataContext"
    | "getSessionNavigationState"
    | "sidebarEntries"
    | "sessionNavigationAgentId"
    | "getRouteSessionKey"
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
    {
      source: SidebarProjectionMemo<SidebarRecentSession>;
      selection: SidebarProjectionMemo<SidebarRecentSession>;
      until: number;
    }
  >();
  let projectionScope: SidebarReferenceMemo | undefined;
  type ChildRead = {
    observation?: ReturnType<ApplicationContext["sessions"]["observeList"]>;
    query: ReturnType<typeof childSessionListQuery> & { involvingMe: true };
  };
  const branches = new Map<string, Map<string, ChildRead>>();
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
  function retireBranch(key: string, branch: Map<string, ChildRead>) {
    branches.delete(key);
    for (const read of branch.values()) {
      read.observation?.dispose();
    }
    branch.clear();
  }
  function dispose() {
    for (const key of reads.keys()) {
      retire(key);
    }
    for (const [key, branch] of branches) {
      retireBranch(key, branch);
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
    for (const [key, branch] of branches) {
      // Keep accepted involvement membership for the lifetime of the pin,
      // including while another owner filter is displayed.
      if (!pins.get(key)) {
        retireBranch(key, branch);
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
      // Keep the latest visible projection for an observed row, so a refresh can
      // retain it without projecting again inside an event handler.
      if (!seeds.has(row.key) || (read !== "invalidated" && read?.observation?.row)) {
        seeds.set(row.key, () => ({
          ...row,
          active: row.key === host.getRouteSessionKey(),
          visuallyActive: row.key === host.getRouteSessionKey(),
        }));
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
        // Register outside the render read phase: a held row can publish immediately.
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
        // A supplemental read can retire the row without clearing its old descriptor.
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
              // Keep unresolved pins hidden. Spend at most one more background read per observation.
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
  function beginProjection(next: SidebarReferenceMemo) {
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
      view = {
        source: new SidebarProjectionMemo(),
        selection: new SidebarProjectionMemo(),
        until: Infinity,
      };
      projections.set(key, view);
    }
    const tree = view.source.read(
      () => [row, ...options.inputs(row)],
      () => {
        view.until = options.until(row);
        return project(row);
      },
      undefined,
      () => Date.now() < view.until,
    );
    const navigation = options.navigation;
    return view.selection.read(
      () => [
        tree,
        navigation.activeRowKey,
        navigation.routeSessionKey,
        navigation.highlightCurrentSession,
      ],
      () => selectSidebarSessionRows([tree], navigation)[0]!,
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
    // The seed can come from a different owner filter or the boot snapshot.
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

  function observeChildren(
    childReads: Map<string, ChildRead>,
    parent: GatewaySessionRow,
    result: SessionsListResult | null,
  ) {
    const context = host.sessionDataContext;
    const sessions = synchronizeSource();
    const connection = scope;
    const parentKey = parent.key;
    if (!host.isConnected || !context || !sessions || !connection || childReads.has(parentKey)) {
      return;
    }
    const knownChildren = parent.childSessions ?? [];
    // Route-only placeholders can be missing links even when the parent has children.
    if (
      (knownChildren.length > 0 || isPersistedSessionRow(parent)) &&
      knownChildren.every((key) => result?.sessions.some((row) => row.key === key))
    ) {
      return;
    }
    const query = { ...childSessionListQuery(parentKey), involvingMe: true } as const;
    const read: ChildRead = { query };
    childReads.set(parentKey, read);
    const isCurrent = () =>
      host.isConnected &&
      host.sessionDataContext === context &&
      sessions.isConnectionScopeCurrent(connection) &&
      childReads.get(parentKey) === read;
    void context.connectionBootstrap.run(
      read,
      async () => {
        await Promise.resolve(); // A held observation can publish synchronously.
        if (!isCurrent()) {
          return;
        }
        let paging = false;
        read.observation = sessions.observeList(query, (snapshot) => {
          if (!isCurrent() || snapshot.loading) {
            return;
          }
          host.sessionData.requestSessionDataUpdate();
          if (snapshot.result && snapshot.pagination?.hasMore && !paging) {
            paging = true;
            void fetchChildSessionRows({
              sessions,
              parentKey,
              involvingMe: true,
              isCurrent,
              initialResult: snapshot.result,
            })
              .catch(() => undefined)
              .finally(() => {
                paging = false;
              });
          }
        });
        await read.observation.refresh().catch(() => undefined);
      },
      { background: true },
    );
  }
  function projectInvolvedBranch(
    rootKey: string,
    result: SessionsListResult | null,
    project: (
      rows: readonly GatewaySessionRow[],
    ) => ReturnType<typeof projectSidebarSessionReference>,
    visibleTree: (session: SidebarRecentSession) => SidebarRecentSession[],
  ) {
    const sessions = synchronizeSource();
    const branch = branches.get(rootKey) ?? new Map<string, ChildRead>();
    const children = [...branch.values()].flatMap((read) =>
      read.observation ? (sessions?.listSnapshot(read.query).result?.sessions ?? []) : [],
    );
    const { session, getRow } = project(children);
    const visible = new Set<string>();
    for (const row of visibleTree(session)) {
      const parent = getRow(row.key);
      if (parent && !parent.archived) {
        visible.add(row.key);
        observeChildren(branch, parent, result);
      }
    }
    for (const [key, read] of branch) {
      if (!visible.has(key)) {
        branch.delete(key);
        read.observation?.dispose();
      }
    }
    if (branch.size) {
      branches.set(rootKey, branch);
    } else {
      branches.delete(rootKey);
    }
    let pending = false;
    const errors = new Map<string, string>();
    for (const [key, read] of branch) {
      const snapshot = read.observation && sessions?.listSnapshot(read.query);
      if (!snapshot?.result) {
        pending ||= !snapshot?.error;
        if (snapshot?.error) {
          errors.set(key, snapshot.error);
        }
      }
    }
    const projectErrors = (row: SidebarRecentSession): SidebarRecentSession => {
      const projectedChildren = row.children.map(projectErrors);
      const childLoadError = errors.get(row.key);
      return childLoadError ||
        projectedChildren.some((child, index) => child !== row.children[index])
        ? { ...row, children: projectedChildren, childLoadError }
        : row;
    };
    const projected = errors.size ? projectErrors(session) : session;
    return pending ? { ...projected, loadingChildren: true } : projected;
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
    projectInvolvedBranch,
    dispose,
  };
}

function resolvePinnedSession(
  host: PersonalNavigationHost,
  key: string,
  navigationState: SidebarSessionNavigationState,
  sidebarPin: boolean,
  rosterResult: SessionsListResult | null | undefined,
  referenceMemo: SidebarReferenceMemo,
) {
  const involvingMe = host.sessionInvolvingMeFilterActive;
  const scopedResultFor = (agentId: string) =>
    rosterResult === undefined ? host.sessionData.resultForAgent(agentId) : rosterResult;
  const project = (row: GatewaySessionRow) => {
    const agentId = host.sessionNavigationAgentId(row);
    if (
      !isPinnableUiSessionRow(row) ||
      areUiSessionKeysEquivalent(key, host.selectedAgentMainSessionKey(agentId))
    ) {
      return navigationState.toSidebarSession(involvingMe ? { ...row, childSessions: [] } : row);
    }
    // Root metadata can come from a descriptor; only scoped lists own child membership.
    const result = scopedResultFor(agentId);
    const reference = (involvedChildren?: readonly GatewaySessionRow[]) => {
      const projected = projectSidebarSessionReference({
        host,
        row,
        agentId,
        navigationState,
        resolveAttention: host.resolveSessionAttention,
        referenceMemo,
        involvingMe,
        result,
        involvedChildren,
      });
      // A descriptor can qualify for the ordinary list without adding it to the current page.
      if (
        !resolved &&
        !projected.visibility.isSessionHidden(row) &&
        sessionMatchesVisibleSessionScope(row, sidebarSessionVisibilityOptions(host, agentId))
      ) {
        projected.session = { ...projected.session, offPageRoot: true };
      }
      return projected;
    };
    const session =
      sidebarPin && involvingMe && row.archived !== true && personalSessionMatchesAgent(host, key)
        ? host.pinnedSessions.projectInvolvedBranch(key, result, reference, (pin) =>
            host.sessionProjection.visibleTree([pin], host),
          )
        : reference().session;
    return filterPinnedSessionChildrenByOwner(session, host.sessionOwnerFilterId);
  };
  const resolved =
    (involvingMe
      ? scopedResultFor(host.sessionNavigationAgentId({ key }))?.sessions.find(
          (candidate) => candidate.key === key,
        )
      : undefined) ?? pinBackingRow(host, key, navigationState);
  if (involvingMe) {
    // Involvement has separate, asynchronous per-branch membership observations.
    return resolved ? project(resolved) : host.pinnedSessions.get(key, project);
  }
  const resultFor = (row: GatewaySessionRow) => scopedResultFor(host.sessionNavigationAgentId(row));
  const data = host.sessionData;
  const projection: PinProjectionOptions = {
    navigation: navigationState,
    inputs: (row) => [
      referenceMemo,
      resultFor(row),
      host.sidebarEntries,
      host.sessionOwnerFilterId,
      host.gatewayPinTime,
      data.childSessionRowsByParent,
      sidebarInitialChildLoading(data),
      data.loadedChildSessionKeys,
      data.childSessionErrorsByParent,
      host.resolveSessionAttention,
    ],
    until: (root) => {
      // A supplemental child can wake without a new canonical list. Never retain its old visibility.
      const now = Date.now();
      const scope = sidebarReferenceScope(
        host,
        host.sessionNavigationAgentId(root),
        resultFor(root),
        referenceMemo,
      );
      let until = scope.until;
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
  referenceMemo: SidebarReferenceMemo = new SidebarProjectionMemo(),
) {
  host.pinnedSessions.beginProjection(referenceMemo);
  let navigationState: SidebarSessionNavigationState | undefined;
  const canonical = new Map(rows.map((row) => [row.key, row]));
  const pins = [...savedSessionReferences(host.sidebarEntries)].flatMap(([key, sidebarPin]) => {
    // Query replacement may retain a descriptor; a known deletion may not.
    if (host.sessionDataContext?.sessions.deletionState(key)) {
      return [];
    }
    navigationState ??= host.getSessionNavigationState();
    const projected =
      host.sessionInvolvingMeFilterActive || navigationState.routeOnlyRow?.key === key
        ? undefined
        : canonical.get(key);
    const row =
      projected ??
      resolvePinnedSession(host, key, navigationState, sidebarPin, rosterResult, referenceMemo);
    return row ? [row] : [];
  });
  if (pins.length) {
    // Visible references bridge query replacement until their owner observations settle.
    host.pinnedSessions.seed(pins);
  }
  const zone = buildReconciledSidebarZone({
    sidebarEntries: host.sidebarEntries,
    rows: [...rows, ...pins],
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
  // The saved pin itself must match; its children cannot qualify it for Pinned.
  // Keep saved references and global rail shortcuts independent of this projection.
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

export function projectUnpinnedSessionRows(
  rows: readonly SidebarRecentSession[],
): SidebarRecentSession[] {
  return rows.map((row) => ({
    ...row,
    pinned: false,
    children: projectUnpinnedSessionRows(row.children),
  }));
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
  // Solo installs must include legacy sessions without owner metadata.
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
