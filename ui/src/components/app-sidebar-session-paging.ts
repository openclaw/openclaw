import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import { isCronSessionDisplayKey } from "../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { resolveGatewayReadRetryDelayMs } from "../lib/gateway-availability.ts";
import { isRetryableGatewayReadError } from "../lib/gateway-errors.ts";
import { groupSidebarSessionRows } from "../lib/sessions/grouping.ts";
import { appendSessionResults } from "../lib/sessions/reconcile.ts";
import { isSubagentSessionKey } from "../lib/sessions/session-key.ts";
import {
  isPrimarySessionListQuery,
  isSessionListInvalidation,
} from "../lib/sessions/session-list-query.ts";
import { supportsWorkerKeyFilter } from "../lib/sessions/session-requests.ts";
import {
  readSessionChangedEvent,
  sessionChangedSnapshots,
} from "../lib/sessions/session-row-reconcile.ts";
import type { SessionListSnapshot } from "../lib/sessions/session-types.ts";
import { MAX_SESSION_LINEAGE_DEPTH } from "./app-sidebar-child-session-data.ts";
import type { AppSidebarOwner } from "./app-sidebar-owner.tsx";
import { sidebarSessionFilter } from "./app-sidebar-session-archive-visibility.ts";
import { resolveSidebarSessionParentKey } from "./app-sidebar-session-parent.ts";
import { isIndependentSessionRoot } from "./app-sidebar-session-tree.ts";
import {
  SIDEBAR_SESSION_PAGE_SIZE,
  sidebarSessionPagination,
} from "./app-sidebar-session-types.ts";
import { publishSidebarSessionList, type SidebarContinuation } from "./session-data-events.ts";
import type { SessionDataOwner } from "./session-data.ts";
import { SidebarProjectionMemo } from "./sidebar-projection-cache.ts";

export async function loadMoreSidebarSessions(
  host: AppSidebarOwner,
  isCurrent: () => boolean,
  requestedSections?: ReadonlySet<string>,
): Promise<void> {
  if (host.sessionsRunningOnly && !requestedSections) {
    await pageSidebarSessions(host.sessionData);
    return;
  }
  const grouping = host.effectiveSessionsGrouping();
  const initial = host.getSessionNavigationState();
  const visibleTree = () =>
    host.sessionProjection.visibleTree(host.visibleSessionRowsInOrder(), host);
  const previousKeys = new Set(visibleTree().map((row) => row.key));
  const initialTotals = new Map(
    host
      .zonedVisibleSections(host.selectedAgentSessionRows(initial))
      .sections.map((group) => [group.id, group.totalRowCount]),
  );
  const complete = () => {
    if (!requestedSections) {
      return visibleTree().some((row) => !previousKeys.has(row.key));
    }
    const sections = host.zonedVisibleSections(
      host.selectedAgentSessionRows(host.getSessionNavigationState()),
    ).sections;
    return [...requestedSections].every((id) => {
      const limit =
        host.sessionData.visibleSessionLimits.get(sidebarSessionPagination(grouping, id).key) ?? 0;
      const section = sections.find((candidate) => candidate.id === id);
      const headerlessOther = id === "ungrouped" && section?.renderHeader === false;
      return (
        (!headerlessOther && host.collapsedSessionSections.has(id)) ||
        (section?.visibleRowCount ?? 0) >= limit
      );
    });
  };
  if (requestedSections && complete()) {
    return;
  }
  let more = await pageSidebarSessions(host.sessionData);
  while (more !== undefined && isCurrent()) {
    if (complete()) {
      return;
    }
    const navigation = host.getSessionNavigationState();
    const rows = host.selectedAgentSessionRows(navigation);
    const entry = host.sessionData.sidebarContinuation;
    const awaiting = new Map<string, number>();
    if (!more && entry?.pendingLineage.size) {
      const held = new Set(initial.visibleSessionRows.map((row) => row.key));
      const added = navigation.visibleSessionRows
        .filter(({ key }) => entry.pendingLineage.has(key) && !held.has(key))
        .map((row) => navigation.toSidebarSession(row));
      for (const section of groupSidebarSessionRows(added, { grouping })) {
        awaiting.set(section.id, section.rows.length);
      }
    }
    let expanded = false;
    for (const group of host.zonedVisibleSections(rows).sections) {
      const total = group.totalRowCount + (awaiting.get(group.id) ?? 0);
      if (
        !requestedSections &&
        group.visibleRowCount &&
        total >
          Math.max(group.visibleRowCount, group.visibleLimit, initialTotals.get(group.id) ?? 0)
      ) {
        host.setVisibleSessionLimit(group.id, group.visibleLimit + SIDEBAR_SESSION_PAGE_SIZE);
        expanded = true;
      }
    }
    if (expanded) {
      continue;
    }
    if (!more) {
      return;
    }
    more = await pageSidebarSessions(host.sessionData, "scan");
  }
}

async function appendDisplayedRoster(owner: SessionDataOwner) {
  const result = owner.sessionsResult;
  const query = owner.sessionListQuery(owner.expandedAgentId());
  if (
    owner.sessionsLoading ||
    owner.sessionsAgentId !== query.agentId ||
    !result?.hasMore ||
    result.nextOffset === null
  ) {
    return undefined;
  }
  const offset = result.nextOffset ?? result.sessions.length;
  await owner.context.sessions.refreshList({ ...query, append: true, offset, force: true });
  const next = owner.sessionsResult;
  if (!next || owner.sessionListError || next === result) {
    return undefined;
  }
  return (
    next.hasMore === true &&
    next.nextOffset !== null &&
    (next.nextOffset ?? next.sessions.length) > offset
  );
}

export function pageSidebarSessions(
  owner: SessionDataOwner,
  intent: "append" | "scan" | "restore" = "append",
) {
  const { gateway, sessions } = owner.context;
  if (!supportsWorkerKeyFilter(gateway.snapshot)) {
    return intent === "restore" ? undefined : appendDisplayedRoster(owner);
  }
  const previous = owner.sidebarContinuation;
  const entry = previous ?? openSidebarContinuation(owner, intent === "restore");
  if (intent !== "restore") {
    return entry?.loadMore(intent === "append" && previous !== undefined);
  }
  if (entry) {
    void sessions.refreshList({ ...entry.scope, force: true });
  }
  return undefined;
}

function openSidebarContinuation(owner: SessionDataOwner, restore: boolean) {
  let retained: SessionListSnapshot | undefined;
  const ordinaryCount = (window: SessionListSnapshot) =>
    window.result?.sessions.filter((row) => !isCronSessionDisplayKey(row.key)).length ?? 0;
  let keepCount = 0;
  const { sessions, gateway, connectionBootstrap } = owner.context;
  const { inputs } = owner;
  const query = owner.sessionListQuery(owner.expandedAgentId());
  const canonical = isPrimarySessionListQuery(query);
  let scope = {
    ...query,
    excludeSubagentKeys: !query.involvingMe,
    excludeCronKeys: !inputs.sessionsShowCron,
  };
  const excluded = ({ key }: GatewaySessionRow) =>
    (scope.excludeSubagentKeys && isSubagentSessionKey(key)) ||
    (scope.excludeCronKeys && isCronSessionDisplayKey(key));
  let snapshot = sessions.listSnapshot(scope);
  if (restore && snapshot.readSucceeded === undefined) {
    return undefined;
  }
  const refreshingPage = { hasMore: true, nextOffset: undefined };
  const projection = new SidebarProjectionMemo<SessionsListResult | null>();
  let grouping = inputs.effectiveSessionsGrouping();
  let showSystem = inputs.sessionsShowSystem;
  let lineageRevision = 0;
  let queue = Promise.resolve();
  let backgroundBatch: Promise<void> | undefined;
  let resumeScan: (() => void) | undefined;
  let parentLimit = SIDEBAR_SESSION_PAGE_SIZE;
  let backgroundLimit = 0;
  const admittedParents = new Set<string>();
  const deferred = new Set<string>();
  type WorkerLookup = {
    controller: AbortController;
    current(): boolean;
    row?: GatewaySessionRow | null;
    refresh?: (pendingOnly?: boolean) => void;
  };
  const workers = new Map<string, WorkerLookup>();
  let revalidateAll = false;
  const stopWorkerEvents = gateway.subscribeEvents((frame) => {
    const { event, payload } = frame;
    if (
      (event === "chat.metadata.changed" &&
        typeof asOptionalRecord(payload)?.usageUpdatedAt !== "number") ||
      isSessionListInvalidation(frame)
    ) {
      revalidateAll = true;
    }
    if (workers.size && (event === "sessions.changed" || event === "session.message")) {
      for (const change of sessionChangedSnapshots(payload)) {
        const info = readSessionChangedEvent(change);
        if (!info) {
          revalidateAll = true;
        } else if (!info.isAncestorReference) {
          workers.get(info.key)?.refresh?.();
        }
      }
    }
  });
  let previousWorker: ((key: string) => GatewaySessionRow | undefined) | undefined;
  const mainKeys = new Set<string>();
  // Replaced, never mutated: the sidebar tree keys its row reuse on this set's identity.
  let pendingLineage = new Set<string>();
  let placed = new Set<string>();
  const entry: SidebarContinuation = {
    get pendingLineage() {
      return pendingLineage;
    },
    get scope() {
      return scope;
    },
    error: snapshot.error,
    synchronize(snoozeExpired = false) {
      const connection = owner.context.gateway.snapshot;
      if (connection.phase !== "connected") {
        resumeScan?.();
        return;
      }
      if (!supportsWorkerKeyFilter(connection)) {
        entry.dispose();
        entry.publish();
      } else if (scope.excludeCronKeys === inputs.sessionsShowCron) {
        resumeScan?.();
        retained ??= snapshot;
        keepCount = ordinaryCount(retained);
        observation?.dispose();
        scope = { ...scope, excludeCronKeys: !inputs.sessionsShowCron };
        snapshot = sessions.listSnapshot(scope);
        observe();
      }
      if (
        owner.sidebarContinuation === entry &&
        (grouping !== inputs.effectiveSessionsGrouping() ||
          showSystem !== inputs.sessionsShowSystem ||
          snoozeExpired)
      ) {
        grouping = inputs.effectiveSessionsGrouping();
        showSystem = inputs.sessionsShowSystem;
        lineageRevision += 1;
        entry.publish();
      }
    },
    publish() {
      if (canonical) {
        if (sessions.presentation.agentId === query.agentId) {
          owner.updateSessions(sessions);
        }
        return;
      }
      publishSidebarSessionList(owner, sessions.listSnapshot(query));
      owner.requestSessionDataUpdate();
    },
    project(primary) {
      if (primary.agentId !== query.agentId) {
        return primary;
      }
      revalidateAll ||= Boolean(sessions.eventSubscriptionError);
      const base = primary.result;
      const continuation = retained?.result ?? snapshot.result;
      const page = retained ? refreshingPage : (snapshot.pagination ?? continuation);
      const result = projection.read(
        () => [base, continuation, page, lineageRevision, sessions.revision],
        () => {
          if (!base || !page || base === continuation) {
            return base;
          }
          const rows = projectWorkers(base.sessions, continuation?.sessions ?? []);
          const hasMore = page.hasMore || [...deferred].some((key) => !placed.has(key));
          const batch = !hasMore && !pendingLineage.size && deferred.size ? queue : undefined;
          if (batch && batch !== backgroundBatch) {
            const connection = sessions.captureConnectionScope();
            void batch.then(() => {
              if (
                backgroundBatch === batch &&
                owner.sidebarContinuation === entry &&
                connection &&
                sessions.isConnectionScopeCurrent(connection)
              ) {
                advanceParents(true);
              }
            });
          }
          backgroundBatch = batch;
          return {
            ...appendSessionResults(base, { ...base, sessions: rows }),
            hasMore,
            nextOffset: page.nextOffset,
          };
        },
      );
      const placing = Boolean(resumeScan && pendingLineage.size && !snapshot.error);
      if (!placing) {
        resumeScan?.();
      }
      return { ...primary, result, loading: primary.loading || snapshot.loading || placing };
    },
    async loadMore(disclose) {
      const connection = sessions.captureConnectionScope();
      if (!connection || resumeScan) {
        return undefined;
      }
      const active = observation;
      if (!disclose && pendingLineage.size) {
        await new Promise<void>((resolve) => {
          resumeScan = resolve;
          entry.publish();
        });
        resumeScan = undefined;
      } else if (!disclose || !advanceParents(false)) {
        await sessions.refreshList({ ...scope, append: true });
      }
      if (
        owner.sidebarContinuation !== entry ||
        observation !== active ||
        !sessions.isConnectionScopeCurrent(connection) ||
        snapshot.readSucceeded === false ||
        snapshot.error
      ) {
        return undefined;
      }
      return (snapshot.pagination ?? snapshot.result)?.hasMore === true;
    },
    dispose() {
      resumeScan?.();
      if (owner.sidebarContinuation === entry) {
        owner.sidebarContinuation = undefined;
      }
      for (const lookup of workers.values()) {
        lookup.controller.abort();
      }
      stopWorkerEvents();
      connectionBootstrap.cancelQueued(entry);
      workers.clear();
      observation?.dispose();
      observation = undefined;
    },
  };
  function advanceParents(background: boolean) {
    parentLimit = admittedParents.size + SIDEBAR_SESSION_PAGE_SIZE;
    backgroundLimit = background ? parentLimit : 0;
    if (!deferred.size) {
      return false;
    }
    lineageRevision += 1;
    entry.publish();
    return true;
  }
  function workerRow(key: string) {
    const previous = workers.get(key);
    if (previous?.current()) {
      return previous.row;
    }
    previous?.controller.abort();
    const connection = sessions.captureConnectionScope();
    if (!connection) {
      workers.delete(key);
      return undefined;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && sessions.isConnectionScopeCurrent(connection);
    const listed = previousWorker?.(key);
    const lookup: WorkerLookup = {
      controller,
      current,
      row: listed?.archived ? undefined : listed,
    };
    let retry: Promise<void> | undefined;
    let attempt = 0;
    let outdated = false;
    const read = async () => {
      if (!current()) {
        return;
      }
      const refresh = outdated;
      outdated = false;
      lookup.refresh = () => {
        outdated = true;
      };
      let worker;
      let failed = false;
      try {
        worker = (await sessions.describe({ key }, { client: connection.client, refresh })).session;
      } catch (error) {
        failed = true;
        if (current() && isRetryableGatewayReadError(error, "sessions.describe")) {
          if (attempt > 0 && lookup.row === undefined) {
            lookup.row = null;
            lineageRevision += 1;
            entry.publish();
          }
          retry = sleepWithAbort(resolveGatewayReadRetryDelayMs(error, attempt++), signal).then(
            enqueue,
            () => undefined,
          );
          return;
        }
      }
      if (current()) {
        if (outdated) {
          enqueue();
          return;
        }
        attempt = 0;
        lookup.row = worker?.key === key && !worker.archived ? worker : null;
        lookup.refresh = (pendingOnly) => {
          if (!pendingOnly || failed) {
            enqueue();
          }
        };
        lineageRevision += 1;
        entry.publish();
      }
    };
    function enqueue() {
      lookup.refresh = undefined;
      queue = queue.then(async () => {
        if (current()) {
          await connectionBootstrap.run(entry, read, { background: true });
          await retry;
        }
      });
    }
    workers.set(key, lookup);
    enqueue();
    return lookup.row;
  }
  function projectWorkers(base: GatewaySessionRow[], held: GatewaySessionRow[]) {
    if (query.involvingMe || query.archivedFilter === "archived") {
      return held;
    }
    const { isSessionHidden } = sidebarSessionFilter(inputs, query.agentId, query.archivedFilter);
    const needed = new Set<string>();
    deferred.clear();
    const pending = new Set<string>();
    const stillShown = new Set<string>();
    const baseRows = new Map(base.map((row) => [row.key, row]));
    for (const row of [...base, ...held]) {
      if (stillShown.has(row.key) || excluded(row) || isSessionHidden(row)) {
        continue;
      }
      if (isIndependentSessionRoot(row, grouping)) {
        stillShown.add(row.key);
        continue;
      }
      const shown = placed.has(row.key) || baseRows.has(row.key);
      let current = row;
      for (let depth = 0; depth < MAX_SESSION_LINEAGE_DEPTH; depth++) {
        const key = resolveSidebarSessionParentKey(current, mainKeys);
        if (!key || !isSubagentSessionKey(key)) {
          break;
        }
        const known = baseRows.get(key);
        if (!known) {
          const limit = shown && !previousWorker?.(key) ? backgroundLimit : parentLimit;
          if (!admittedParents.has(key) && admittedParents.size >= limit) {
            deferred.add(row.key);
            break;
          }
          admittedParents.add(key);
          needed.add(key);
        }
        const parent = known ?? workerRow(key);
        if (!parent) {
          if (parent === undefined && !shown) {
            pending.add(row.key);
          }
          break;
        }
        current = parent;
      }
      if (shown || (!pending.has(row.key) && !deferred.has(row.key))) {
        stillShown.add(row.key);
      }
    }
    const connection = sessions.captureConnectionScope();
    previousWorker = (key) =>
      connection && sessions.isConnectionScopeCurrent(connection) ? baseRows.get(key) : undefined;
    placed = stillShown;
    if (
      pending.size !== pendingLineage.size ||
      [...pending].some((key) => !pendingLineage.has(key))
    ) {
      pendingLineage = pending;
    }
    const visible = held.filter((row) => !deferred.has(row.key) || placed.has(row.key));
    for (const [key, lookup] of workers) {
      if (!needed.has(key)) {
        lookup.controller.abort();
        workers.delete(key);
      } else if (lookup.row) {
        visible.push(lookup.row);
      }
    }
    return visible;
  }

  owner.sidebarContinuation = entry;
  let observation: ReturnType<typeof sessions.observeList> | undefined;
  function apply(next: SessionListSnapshot) {
    if (owner.sidebarContinuation !== entry) {
      return;
    }
    const previous = snapshot;
    snapshot = next;
    entry.error = next.error;
    if (next.pagination?.prefixSampledAt !== undefined && next.pagination !== previous.pagination) {
      for (const lookup of workers.values()) {
        lookup.refresh?.(!revalidateAll && !sessions.eventSubscriptionError);
      }
      revalidateAll = false;
    }
    if (retained && next.pagination && next.pagination !== previous.pagination) {
      const { hasMore, nextOffset } = next.pagination;
      if (
        inputs.sessionsShowCron &&
        hasMore &&
        typeof nextOffset === "number" &&
        ordinaryCount(next) < keepCount
      ) {
        void sessions.refreshList({ ...scope, append: true, offset: nextOffset });
        return;
      }
      retained = undefined;
    }
    entry.publish();
  }
  function observe(prefix?: SessionListSnapshot) {
    const selected = scope;
    const source = sessions.observeList(selected, apply, prefix);
    if (owner.sidebarContinuation !== entry || scope !== selected) {
      source.dispose();
      return;
    }
    observation = source;
    if (retained) {
      void source.refresh({ minimumRows: Math.max(scope.limit, keepCount) }).catch(() => undefined);
    }
  }
  const prefix = !restore && !snapshot.result ? sessions.listSnapshot(query) : undefined;
  const page = prefix?.result;
  observe(
    prefix?.agentId === query.agentId &&
      page?.nextOffset &&
      page.nextOffset <= page.sessions.length &&
      !page.sessions.some(excluded)
      ? prefix
      : undefined,
  );
  return owner.sidebarContinuation === entry ? entry : undefined;
}
