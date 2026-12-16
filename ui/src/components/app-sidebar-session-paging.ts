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
import { SIDEBAR_SESSION_PAGE_SIZE } from "./app-sidebar-session-types.ts";
import { publishSidebarSessionList, type SidebarContinuation } from "./session-data-events.ts";
import type { SessionDataOwner } from "./session-data.ts";
import { SidebarProjectionMemo } from "./sidebar-projection-cache.ts";

export async function loadMoreSidebarSessions(host: AppSidebarOwner): Promise<void> {
  if (host.sessionData.sessionsLoading) {
    return;
  }
  const sessions = host.sessionData.context.sessions;
  const scope = sessions.captureConnectionScope();
  if (!scope) {
    return;
  }
  const query = () => JSON.stringify(host.sessionData.sessionListQuery(host.expandedAgentId()));
  const initialQuery = query();
  const mode = host.sidebarAgentsMode;
  const grouping = host.effectiveSessionsGrouping();
  const showCron = host.sessionsShowCron;
  const initial = host.getSessionNavigationState();
  let rows = host.selectedAgentSessionRows(initial);
  const visibleTree = () => host.sessionProjection.visibleTree(rows, host);
  const previousKeys = new Set(visibleTree().map((row) => row.key));
  const previousGroups = new Map(
    host.zonedVisibleSections(rows).sections.map((group) => [group.id, group]),
  );
  const awaiting = new Map<string, number>();
  for (let first = true; ; first = false) {
    const more = await pageSidebarSessions(host.sessionData, first ? "append" : "scan");
    if (
      more === undefined ||
      host.sessionData.context.sessions !== sessions ||
      host.sidebarAgentsMode !== mode ||
      host.effectiveSessionsGrouping() !== grouping ||
      host.sessionsShowCron !== showCron ||
      !sessions.isConnectionScopeCurrent(scope) ||
      query() !== initialQuery
    ) {
      return;
    }
    const navigation = host.getSessionNavigationState();
    rows = host.selectedAgentSessionRows(navigation);
    const pending = host.sessionData.sidebarContinuation?.pendingLineage;
    if (pending?.size) {
      const held = new Set(initial.visibleSessionRows.map((row) => row.key));
      const added = navigation.visibleSessionRows.filter(
        ({ key }) => pending.has(key) && !held.has(key),
      );
      if (added.length) {
        for (const section of groupSidebarSessionRows(
          added.map((row) => navigation.toSidebarSession(row)),
          { grouping },
        )) {
          awaiting.set(section.id, section.rows.length);
        }
        break;
      }
    }
    if (!more || visibleTree().some((row) => !previousKeys.has(row.key))) {
      break;
    }
  }
  for (const group of host.zonedVisibleSections(rows).sections) {
    const previousGroup = previousGroups.get(group.id);
    const total = group.totalRowCount + (awaiting.get(group.id) ?? 0);
    if (
      group.visibleRowCount > 0 &&
      total >
        Math.max(group.visibleRowCount, group.visibleLimit, previousGroup?.totalRowCount ?? 0) &&
      (!previousGroup || group.visibleLimit === previousGroup.visibleLimit)
    ) {
      host.setVisibleSessionLimit(group.id, group.visibleLimit + SIDEBAR_SESSION_PAGE_SIZE);
    }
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
  const { gateway } = owner.context;
  if (!supportsWorkerKeyFilter(gateway.snapshot)) {
    return intent === "restore" ? undefined : appendDisplayedRoster(owner);
  }
  const previous = owner.sidebarContinuation;
  const entry = previous ?? openSidebarContinuation(owner, intent === "restore");
  if (intent !== "restore") {
    return entry?.loadMore(intent === "append" && previous !== undefined);
  }
  if (entry) {
    void owner.context.sessions.refreshList({ ...entry.scope, force: true });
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
    excludeSubagentKeys: true,
    excludeCronKeys: !inputs.sessionsShowCron,
  };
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
  let resumeScan: (() => void) | undefined;
  let parentLimit = SIDEBAR_SESSION_PAGE_SIZE;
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
  const pendingLineage = new Set<string>();
  let placed = new Set<string>();
  const entry: SidebarContinuation = {
    pendingLineage,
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
          if (!base || !page) {
            return base;
          }
          const rows = projectWorkers(base.sessions, continuation?.sessions ?? []);
          return {
            ...appendSessionResults(base, { ...base, sessions: rows }),
            hasMore: deferred.size > 0 || page.hasMore,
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
      if (disclose) {
        parentLimit = admittedParents.size + SIDEBAR_SESSION_PAGE_SIZE;
      }
      if (disclose && deferred.size) {
        lineageRevision += 1;
        entry.publish();
      } else {
        await sessions.refreshList({ ...scope, append: true });
      }
      const canScan = () =>
        (snapshot.pagination ?? snapshot.result)?.hasMore === true &&
        [...deferred].every((key) => placed.has(key));
      if (pendingLineage.size && canScan() && !snapshot.error) {
        await new Promise<void>((resolve) => {
          resumeScan = resolve;
          entry.publish();
        });
        resumeScan = undefined;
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
      return canScan();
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
          void sleepWithAbort(resolveGatewayReadRetryDelayMs(error, attempt++), signal).then(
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
      queue = queue.then(() =>
        current() ? connectionBootstrap.run(entry, read, { background: true }) : undefined,
      );
    }
    workers.set(key, lookup);
    enqueue();
    return lookup.row;
  }
  function projectWorkers(base: GatewaySessionRow[], held: GatewaySessionRow[]) {
    if (query.archivedFilter === "archived") {
      return held;
    }
    const { isSessionHidden } = sidebarSessionFilter(inputs, query.agentId, query.archivedFilter);
    const needed = new Set<string>();
    deferred.clear();
    pendingLineage.clear();
    const stillShown = new Set<string>();
    const baseRows = new Map(base.map((row) => [row.key, row]));
    for (const row of [...base, ...held]) {
      if (
        stillShown.has(row.key) ||
        isSubagentSessionKey(row.key) ||
        (!inputs.sessionsShowCron && isCronSessionDisplayKey(row.key)) ||
        isSessionHidden(row)
      ) {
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
          if (!admittedParents.has(key) && admittedParents.size >= parentLimit) {
            deferred.add(row.key);
            break;
          }
          admittedParents.add(key);
          needed.add(key);
        }
        const parent = known ?? workerRow(key);
        if (!parent) {
          if (parent === undefined && !shown) {
            pendingLineage.add(row.key);
          }
          break;
        }
        current = parent;
      }
      if (shown || (!pendingLineage.has(row.key) && !deferred.has(row.key))) {
        stillShown.add(row.key);
      }
    }
    const connection = sessions.captureConnectionScope();
    previousWorker = (key) =>
      connection && sessions.isConnectionScopeCurrent(connection) ? baseRows.get(key) : undefined;
    placed = stillShown;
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
  function observe() {
    const selected = scope;
    const source = sessions.observeList(selected, apply);
    if (owner.sidebarContinuation !== entry || scope !== selected) {
      source.dispose();
      return;
    }
    observation = source;
    if (retained) {
      const minimumRows = Math.max(scope.limit ?? 0, keepCount);
      void source.refresh({ minimumRows }).catch(() => undefined);
    }
  }
  observe();
  return owner.sidebarContinuation === entry ? entry : undefined;
}
