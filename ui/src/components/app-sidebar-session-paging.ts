import { sleepWithAbort } from "@openclaw/retry";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { resolveGatewayReadRetryDelayMs } from "../lib/gateway-availability.ts";
import { isRetryableGatewayReadError } from "../lib/gateway-errors.ts";
import { appendSessionResults } from "../lib/sessions/reconcile.ts";
import { isSubagentSessionKey } from "../lib/sessions/session-key.ts";
import {
  isPrimarySessionListQuery,
  prepareSessionRefreshOptions,
  supportsWorkerKeyFilter,
} from "../lib/sessions/session-list-query.ts";
import { MAX_SESSION_LINEAGE_DEPTH } from "./app-sidebar-child-session-data.ts";
import type { AppSidebarOwner } from "./app-sidebar-owner.tsx";
import { resolveSidebarSessionParentKey } from "./app-sidebar-session-parent.ts";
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
  const initial = host.getSessionNavigationState();
  let rows = host.selectedAgentSessionRows(initial);
  const previousKeys = new Set(rows.map((row) => row.key));
  const previousGroups = new Map(
    host.zonedVisibleSections(rows).sections.map((group) => [group.id, group]),
  );
  // Server pages include workers and scheduled/system sessions hidden by the projection.
  for (;;) {
    const more = await host.sessionData.loadMoreSidebarSessions();
    if (
      more === undefined ||
      host.sessionData.context.sessions !== sessions ||
      host.sidebarAgentsMode !== mode ||
      host.effectiveSessionsGrouping() !== grouping ||
      !sessions.isConnectionScopeCurrent(scope) ||
      query() !== initialQuery
    ) {
      return;
    }
    const navigation = host.getSessionNavigationState();
    rows = host.selectedAgentSessionRows(navigation);
    if (!more || rows.some((row) => !previousKeys.has(row.key))) {
      break;
    }
    const pending = host.sessionData.sidebarContinuation?.pendingLineage;
    if (pending?.size) {
      const held = new Set(initial.visibleSessionRows.map((row) => row.key));
      if (navigation.visibleSessionRows.some(({ key }) => pending.has(key) && !held.has(key))) {
        break;
      }
    }
  }
  for (const group of host.zonedVisibleSections(rows).sections) {
    const previousGroup = previousGroups.get(group.id);
    if (
      group.visibleRowCount > 0 &&
      group.visibleRowCount < group.totalRowCount &&
      group.totalRowCount > (previousGroup?.totalRowCount ?? 0) &&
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

export function pageSidebarSessions(owner: SessionDataOwner, restore = false) {
  const { gateway } = owner.context;
  if (!supportsWorkerKeyFilter(gateway.snapshot)) {
    return restore ? undefined : appendDisplayedRoster(owner);
  }
  const entry = owner.sidebarContinuation ?? openSidebarContinuation(owner, restore);
  return restore ? undefined : entry?.loadMore();
}

function openSidebarContinuation(owner: SessionDataOwner, restore: boolean) {
  const { sessions, gateway } = owner.context;
  const query = owner.sessionListQuery(owner.expandedAgentId());
  const canonical = isPrimarySessionListQuery(query);
  const scope = {
    ...prepareSessionRefreshOptions(query, gateway.snapshot),
    excludeSubagentKeys: true,
  };
  let snapshot = sessions.listSnapshot(scope);
  if (restore && snapshot.readSucceeded === undefined) {
    return undefined;
  }
  const projection = new SidebarProjectionMemo<SessionsListResult | null>();
  let lineageRevision = 0;
  type WorkerLookup = {
    controller: AbortController;
    current(): boolean;
    row?: GatewaySessionRow | null;
  };
  const workers = new Map<string, WorkerLookup>();
  const mainKeys = new Set<string>();
  const pendingLineage = new Set<string>();
  const entry: SidebarContinuation = {
    pendingLineage,
    scope,
    error: snapshot.error,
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
      const base = primary.result;
      const continuation = snapshot.result;
      const page = snapshot.pagination ?? continuation;
      const result = projection.read(
        () => [base, continuation, page, lineageRevision],
        () => {
          const rows = projectWorkers(base?.sessions ?? [], continuation?.sessions ?? []);
          return base && page
            ? {
                ...appendSessionResults(base, { ...base, sessions: rows }),
                hasMore: page.hasMore,
                nextOffset: page.nextOffset,
              }
            : base;
        },
      );
      return { ...primary, result, loading: primary.loading || snapshot.loading };
    },
    async loadMore() {
      const connection = sessions.captureConnectionScope();
      if (!connection) {
        return undefined;
      }
      await sessions.refreshList({ ...scope, append: true });
      if (
        owner.sidebarContinuation !== entry ||
        !sessions.isConnectionScopeCurrent(connection) ||
        snapshot.readSucceeded === false ||
        snapshot.error
      ) {
        return undefined;
      }
      return (snapshot.pagination ?? snapshot.result)?.hasMore === true;
    },
    dispose() {
      for (const lookup of workers.values()) {
        lookup.controller.abort();
      }
      workers.clear();
      observation?.dispose();
      observation = undefined;
    },
  };
  const resolve = async (key: string) => {
    const connection = sessions.captureConnectionScope();
    if (!connection) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && sessions.isConnectionScopeCurrent(connection);
    const lookup: WorkerLookup = { controller, current };
    workers.set(key, lookup);
    for (let attempt = 0; current(); attempt++) {
      let worker;
      try {
        worker = (await sessions.describe({ key }, { client: connection.client })).session;
      } catch (error) {
        if (isRetryableGatewayReadError(error, "sessions.describe")) {
          await sleepWithAbort(resolveGatewayReadRetryDelayMs(error, attempt), signal).catch(
            () => undefined,
          );
          continue;
        }
      }
      if (current()) {
        lookup.row = worker?.key === key && !worker.archived ? worker : null;
        lineageRevision += 1;
        entry.publish();
      }
      return;
    }
  };
  function projectWorkers(base: GatewaySessionRow[], held: GatewaySessionRow[]) {
    const needed = new Set<string>();
    pendingLineage.clear();
    let knownRows: Map<string, GatewaySessionRow> | undefined;
    for (const row of held) {
      let key = resolveSidebarSessionParentKey(row, mainKeys);
      for (
        let depth = 0;
        key && isSubagentSessionKey(key) && depth < MAX_SESSION_LINEAGE_DEPTH;
        depth++
      ) {
        knownRows ??= new Map([...held, ...base].map((candidate) => [candidate.key, candidate]));
        const known = knownRows.get(key);
        if (known) {
          key = resolveSidebarSessionParentKey(known, mainKeys);
          continue;
        }
        needed.add(key);
        const lookup = workers.get(key);
        if (!lookup?.current()) {
          lookup?.controller.abort();
          void resolve(key);
        } else if (lookup.row !== undefined) {
          key = resolveSidebarSessionParentKey(lookup.row ?? undefined, mainKeys);
          continue;
        }
        pendingLineage.add(row.key);
        break;
      }
    }
    const visible = needed.size ? [...held] : held;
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
  observation = sessions.observeList(scope, (next) => {
    if (owner.sidebarContinuation !== entry) {
      return;
    }
    const previous = snapshot;
    snapshot = next;
    entry.error = next.error;
    if (next.pagination?.prefixSampledAt !== undefined && next.pagination !== previous.pagination) {
      for (const [key, lookup] of workers) {
        if (lookup.row !== undefined) {
          workers.delete(key);
        }
      }
    }
    entry.publish();
  });
  if (owner.sidebarContinuation !== entry) {
    observation.dispose();
    return undefined;
  }
  if (restore) {
    void sessions.refreshList({ ...scope, force: true });
  }
  return entry;
}
