import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { RouteLocation } from "@openclaw/uirouter";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { monotonicNow } from "../../../../src/shared/monotonic-time.ts";
import { isCronSessionDisplayKey } from "../../../../src/shared/session-list-visibility.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { activityPersonFromPath, activityPersonLocation } from "../../app-route-paths.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { PresenceViewer } from "../../lib/presence-users.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { isSessionWorking } from "../../lib/session-run-state.ts";
import { createSessionEventRefreshCoordinator } from "../../lib/sessions/event-refresh-coordinator.ts";
import { isSubagentSessionKey, parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { requestSessionListParams } from "../../lib/sessions/session-requests.ts";
import { createSessionRowProvenance } from "../../lib/sessions/session-row-provenance.ts";
import {
  createExistingSessionMatcher,
  hasSessionChangedAncestorCoverage,
  parseSessionChangedEvent,
} from "../../lib/sessions/session-row-reconcile.ts";
import {
  canonicalSessionActivityLocation,
  readSessionActivityChange,
  reconcileSessionActivity,
  activityRowIdentity,
  reconcileSessionActivityRead,
  withActiveSessions,
  withMissingActiveSessions,
  sessionActivityLocation,
  timeFilterDays,
  type SessionActivityFilters,
} from "./session-activity.ts";

export const ACTIVITY_SUMMARY_ENSURE_METHOD = "sessions.activitySummary.ensure";
const SUMMARY_BATCH_SIZE = 20;
const SEARCH_EVENT_QUIET_MS = 5_000;
const SEARCH_EVENT_MAX_DELAY_MS = 15_000;

function searchedSessionListExcludesChange(result: SessionsListResult, payload: unknown): boolean {
  const parsed = parseSessionChangedEvent(payload);
  if (!parsed) {
    return false;
  }
  const [change, event, row] = parsed;
  if (
    event.catalogChanged === true ||
    event.phase === "reset" ||
    change.reason === "sharing" ||
    change.reason === "profile-identity" ||
    !Array.isArray(event.ancestorSessions) ||
    event.ancestorSessions.length > 0 ||
    (Array.isArray(event.ancestorSessionRefs) && event.ancestorSessionRefs.length > 0)
  ) {
    return false;
  }
  const excluded =
    isSubagentSessionKey(change.key) ||
    isCronSessionDisplayKey(change.key) ||
    change.reason === "activity-summary";
  return (
    excluded &&
    !result.sessions.some(createExistingSessionMatcher(change.key, change.agentId)) &&
    hasSessionChangedAncestorCoverage(result.sessions, change.key, [
      typeof row.parentSessionKey === "string" ? row.parentSessionKey : undefined,
      typeof row.controlOwnerSessionKey === "string" ? row.controlOwnerSessionKey : undefined,
      typeof row.spawnedBy === "string" ? row.spawnedBy : undefined,
      typeof row.sidebarParentKey === "string" ? row.sidebarParentKey : undefined,
    ])
  );
}

function summaryRowKey(row: Pick<GatewaySessionRow, "key" | "agentId">): string {
  const { agentId, key } = row;
  const parsed = parseAgentSessionKey(key);
  return parsed && (agentId == null || agentId === parsed.agentId)
    ? key
    : JSON.stringify([agentId, key]);
}

function eventNamesProfile(session: unknown, profileId: string | undefined): boolean {
  const row = asNullableRecord(session);
  if (!row || !profileId) {
    return false;
  }
  const matches = (actor: unknown) => {
    const identity = asNullableRecord(asNullableRecord(actor)?.identity);
    return identity?.type === "profile" && identity.id === profileId;
  };
  return (
    matches(row.createdActor) ||
    matches(asNullableRecord(row.owner)?.actor) ||
    (Array.isArray(row.participants) && row.participants.some(matches)) ||
    (Array.isArray(row.expandedParticipants) && row.expandedParticipants.some(matches))
  );
}

function summaryRevision(row: GatewaySessionRow): string {
  return JSON.stringify([
    row.sessionId,
    row.updatedAt,
    row.lastActivityAt,
    row.activitySummary?.updatedAt,
  ]);
}

function isAccessDenied(error: unknown): boolean {
  return error instanceof GatewayRequestError && error.gatewayCode === "FORBIDDEN";
}

export function createSessionActivity(notify: () => void) {
  let currentResult: SessionsListResult | undefined;
  let resolvedPersonId: string | undefined;
  let currentError: string | undefined;
  let forbidden = false;
  let runningLimit: { total: number } | undefined;
  let runningExtras: ReadonlySet<string> = new Set();
  let runningUnavailable = false;
  let runningOnly = false;
  let runningRequest: { controller: AbortController; promise: Promise<void> } | undefined;
  let activeParams: Parameters<typeof requestSessionListParams>[1] | undefined;
  let requestState: "idle" | "deferred" | "loading" | "retrying" = "idle";
  let currentClient: GatewayBrowserClient | null = null;
  let connected = false;
  let currentQueryKey: string | undefined;
  let pendingRequest:
    | {
        initial: boolean;
        controller: AbortController;
        completion: ReturnType<typeof createDeferredCore<void>>;
        presentation: ReturnType<typeof createDeferredCore<void>>;
      }
    | undefined;
  let read: { promise: Promise<void> } | undefined;
  let summaryPending: AbortController | undefined;
  let settledSummaries: WeakRef<SessionsListResult> | undefined;
  const summaryAttempts = new Map<string, string>();
  const summaryRetries = new Set<string>();
  let summariesAllowed = false;
  let currentFilters: SessionActivityFilters | null = null;
  const historyRows = createSessionRowProvenance();
  let historyRevision = 0;
  let normalizedLocation = "";
  const observesPageLifecycle =
    typeof document !== "undefined" && typeof globalThis.addEventListener === "function";
  let pageActive = !observesPageLifecycle || document.visibilityState !== "hidden";
  let searchBurstDeadline = 0;
  let searchEventTimer: ReturnType<typeof setTimeout> | undefined;
  const eventRefresh = createSessionEventRefreshCoordinator({
    active: pageActive,
    refresh: () => load(currentClient, currentFilters, "refresh"),
  });
  function cancelSearchRefresh(): void {
    clearTimeout(searchEventTimer);
    searchEventTimer = undefined;
    searchBurstDeadline = 0;
  }
  function resetSummaries(): void {
    summaryPending?.abort();
    summaryPending = undefined;
    settledSummaries = undefined;
    summaryAttempts.clear();
    summaryRetries.clear();
  }

  function applySummaryBatch(
    result: SessionsListResult,
    requestedKeys: ReadonlyMap<GatewaySessionRow, string>,
    summaries: ReadonlyMap<string, Pick<GatewaySessionRow, "activitySummary">> | null,
  ): void {
    currentResult = {
      ...result,
      sessions: result.sessions.map((row) => {
        const key = requestedKeys.get(row);
        if (key === undefined) {
          return row;
        }
        const update = summaries?.get(key);
        if (summaries && !update) {
          return row;
        }
        const activitySummary = update
          ? update.activitySummary
          : { ...row.activitySummary, state: "unavailable" as const };
        return historyRows.inheritRow({ ...row, activitySummary }, row);
      }),
    };
  }

  function suspendRequests(): void {
    runningRequest?.controller.abort();
    runningRequest = undefined;
    cancelSearchRefresh();
    eventRefresh.reset();
    pendingRequest?.presentation.resolve();
    pendingRequest?.controller.abort();
    pendingRequest = undefined;
    resetSummaries();
    requestState = "idle";
    connected = false;
  }

  function resetQuery(): void {
    suspendRequests();
    read = undefined;
    currentError = undefined;
    forbidden = false;
    currentClient = null;
    currentQueryKey = undefined;
    currentResult = undefined;
    resolvedPersonId = undefined;
    runningLimit = undefined;
    runningExtras = new Set();
    runningUnavailable = false;
    runningOnly = false;
    currentFilters = null;
    historyRows.reset();
    normalizedLocation = "";
  }

  function retrySummary(row: GatewaySessionRow): void {
    if (
      !summariesAllowed ||
      row.activitySummary?.canEnsure !== true ||
      !currentResult?.sessions.includes(row)
    ) {
      return;
    }
    settledSummaries = undefined;
    summaryAttempts.delete(summaryRowKey(row));
    summaryRetries.add(summaryRowKey(row));
    void ensureSummaries();
  }

  function needsSummary(row: GatewaySessionRow, knownKey?: string): boolean {
    if (row.activitySummary?.canEnsure !== true) {
      return false;
    }
    const stale = row.activitySummary.state === "stale";
    if (!stale && !summaryRetries.size) {
      return false;
    }
    if (stale && !summaryAttempts.size) {
      return true;
    }
    const key = knownKey ?? summaryRowKey(row);
    if (!stale && !summaryRetries.has(key)) {
      return false;
    }
    const attempted = summaryAttempts.get(key);
    return attempted === undefined || attempted !== summaryRevision(row);
  }

  async function ensureSummaries(): Promise<void> {
    const client = currentClient;
    const queryKey = currentQueryKey;
    if (!client || !currentResult || !summariesAllowed || summaryPending) {
      return;
    }
    if (!pageActive) {
      eventRefresh.schedule();
      return;
    }
    if (settledSummaries?.deref() === currentResult) {
      return;
    }
    if (summaryAttempts.size || summaryRetries.size) {
      // Any writable occurrence keeps a tracked key alive, even if its recap is current.
      const unseen = new Set([...summaryAttempts.keys(), ...summaryRetries]);
      for (const row of currentResult.sessions) {
        if (row.activitySummary?.canEnsure === true) {
          unseen.delete(summaryRowKey(row));
          if (!unseen.size) {
            break;
          }
        }
      }
      for (const key of unseen) {
        summaryAttempts.delete(key);
        summaryRetries.delete(key);
      }
    }
    const candidates = currentResult.sessions.filter((row) => needsSummary(row));
    if (candidates.length === 0) {
      settledSummaries = new WeakRef(currentResult);
      return;
    }
    const pending = new AbortController();
    summaryPending = pending;
    const current = () =>
      summaryPending === pending &&
      currentClient === client &&
      currentQueryKey === queryKey &&
      summariesAllowed &&
      !pending.signal.aborted;
    try {
      for (let offset = 0; offset < candidates.length && current(); offset += SUMMARY_BATCH_SIZE) {
        const batch = candidates.slice(offset, offset + SUMMARY_BATCH_SIZE);
        const batchKeys = new Set(batch.map((row) => row.key));
        const latestRows = new Map<string, GatewaySessionRow>();
        for (const row of currentResult.sessions) {
          if (batchKeys.has(row.key)) {
            latestRows.set(summaryRowKey(row), row);
          }
        }
        const sessions: Pick<GatewaySessionRow, "key" | "agentId">[] = [];
        const requestedKeys = new Map<GatewaySessionRow, string>();
        for (const candidate of batch) {
          const key = summaryRowKey(candidate);
          const row = latestRows.get(key);
          if (row && row.sessionId === candidate.sessionId && needsSummary(row, key)) {
            sessions.push({ key: row.key, ...(row.agentId ? { agentId: row.agentId } : {}) });
            requestedKeys.set(row, key);
          }
        }
        if (!sessions.length) {
          continue;
        }
        for (const [row, key] of requestedKeys) {
          summaryAttempts.set(key, summaryRevision(row));
          summaryRetries.delete(key);
        }
        try {
          const result = await client.request<{
            sessions: Array<Pick<GatewaySessionRow, "key" | "agentId" | "activitySummary">>;
          }>(ACTIVITY_SUMMARY_ENSURE_METHOD, { sessions }, { signal: pending.signal });
          if (!current() || !currentResult) {
            return;
          }
          const summaries = new Map(result.sessions.map((row) => [summaryRowKey(row), row]));
          applySummaryBatch(currentResult, requestedKeys, summaries);
        } catch {
          if (!current() || !currentResult) {
            return;
          }
          applySummaryBatch(currentResult, requestedKeys, null);
        }
        notify();
      }
    } finally {
      if (summaryPending === pending) {
        summaryPending = undefined;
        notify();
        void ensureSummaries();
      }
    }
  }

  function personLabel(id: string, presence: readonly PresenceViewer[]): string | undefined {
    return (
      currentResult?.people?.find((person) => person.identity.id === id)?.label ??
      presence.find((person) => person.identity?.id === id)?.name
    );
  }

  function canonicalLocation(
    location: RouteLocation,
    basePath: string,
    presence: readonly PresenceViewer[],
  ): RouteLocation | null {
    if (!currentFilters?.personId || !currentResult?.involvingProfileId || loading()) {
      return null;
    }
    const personId = currentResult.involvingProfileId;
    const canonical = canonicalSessionActivityLocation(
      location,
      personId,
      personLabel(personId, presence),
      basePath,
    );
    if (!canonical) {
      normalizedLocation = "";
      return null;
    }
    const source = `${location.pathname}${location.search}${location.hash}`;
    if (normalizedLocation === source) {
      return null;
    }
    normalizedLocation = source;
    return canonical;
  }

  function locationForFilters(
    filters: SessionActivityFilters,
    current: RouteLocation,
    basePath: string,
    presence: readonly PresenceViewer[],
  ) {
    const location = sessionActivityLocation(
      filters,
      basePath,
      filters.personId ? personLabel(filters.personId, presence) : undefined,
    );
    const currentId = resolvedPersonId ?? currentFilters?.personId;
    if (filters.personId && filters.personId === currentId) {
      location.pathname = activityPersonFromPath(current.pathname, basePath)
        ? current.pathname
        : activityPersonLocation(
            filters.personId,
            basePath,
            personLabel(filters.personId, presence),
            32,
          ).pathname;
    }
    return location;
  }

  const handlePageLifecycle = (event: Event): void => {
    const leaving = event.type === "pagehide";
    const interrupted =
      pendingRequest !== undefined ||
      summaryPending !== undefined ||
      searchEventTimer !== undefined;
    pageActive = !leaving && document.visibilityState !== "hidden";
    if (!pageActive) {
      resetSummaries();
      cancelSearchRefresh();
    }
    eventRefresh.setActive(pageActive, leaving || interrupted);
  };

  function invalidate(payload?: unknown): void {
    if (connected && currentClient && currentFilters) {
      const event = asNullableRecord(payload);
      const reason = event?.reason ?? asNullableRecord(event?.session)?.reason;
      if (reason === "sharing" || reason === "profile-identity") {
        void load(currentClient, currentFilters, "authority");
        return;
      }
      if (forbidden) {
        return;
      }
      if (
        currentFilters.query &&
        currentResult &&
        searchedSessionListExcludesChange(currentResult, payload)
      ) {
        return;
      }
      const change = readSessionActivityChange(payload);
      const key = change?.key ?? event?.sessionKey;
      if (
        reason === "patch" &&
        currentFilters.personId &&
        currentResult &&
        typeof key === "string" &&
        !currentResult.sessions.some((row) => row.key === key) &&
        !eventNamesProfile(event?.session, resolvedPersonId)
      ) {
        eventRefresh.scheduleFallback();
        return;
      }
      if (change) {
        const next =
          currentResult && !currentFilters.personId && !currentFilters.query
            ? reconcileSessionActivity(currentResult, [change], historyRows, ++historyRevision)
            : undefined;
        if (next) {
          currentResult = next.result;
          notify();
        }
        if (next && !next.requiresRefresh) {
          eventRefresh.scheduleFallback();
          return;
        }
      }
      if (
        pageActive &&
        currentFilters.query &&
        typeof key === "string" &&
        event?.catalogChanged !== true &&
        event?.phase !== "reset"
      ) {
        const now = monotonicNow();
        searchBurstDeadline ||= now + SEARCH_EVENT_MAX_DELAY_MS;
        clearTimeout(searchEventTimer);
        searchEventTimer = setTimeout(
          () => {
            cancelSearchRefresh();
            eventRefresh.wake();
          },
          Math.min(searchBurstDeadline - now, SEARCH_EVENT_QUIET_MS),
        );
      } else {
        cancelSearchRefresh();
        eventRefresh.schedule();
      }
    }
  }

  // Rows only the active read supplied stay until that read confirms they ended.
  function adoptActive(
    active: SessionsListResult,
    unconfirmed: ReadonlySet<string>,
    revision: number,
  ): void {
    if (!currentResult) {
      return;
    }
    runningUnavailable = false;
    runningLimit = active.hasMore
      ? { total: active.totalCount ?? active.sessions.length }
      : undefined;
    const kept = unconfirmed.size
      ? currentResult.sessions.filter((row) => !unconfirmed.has(activityRowIdentity(row)))
      : currentResult.sessions;
    const merged = withActiveSessions({ ...currentResult, sessions: kept }, active);
    if (merged.sessions === kept) {
      runningExtras = new Set();
    } else {
      // withActiveSessions preserves row references until reconciliation.
      const held = new Set(kept);
      runningExtras = new Set(
        merged.sessions.filter((row) => !held.has(row)).map(activityRowIdentity),
      );
    }
    currentResult = reconcileSessionActivityRead(merged, currentResult, historyRows, revision);
  }

  function denyAccess(error: unknown): void {
    forbidden = true;
    runningUnavailable = false;
    runningOnly = false;
    cancelSearchRefresh();
    eventRefresh.absorb();
    currentResult = undefined;
    resolvedPersonId = undefined;
    historyRows.reset();
    resetSummaries();
    currentError = formatUiError(error);
  }

  /** Retries only the active source; Recent and accepted running rows stay meanwhile. */
  function retryRunning(): Promise<void> {
    // A failed Running read retries alone, even while Recent is still being read.
    if (pendingRequest && !runningUnavailable) {
      return pendingRequest.completion.promise;
    }
    if (runningRequest) {
      return runningRequest.promise;
    }
    const client = currentClient;
    const params = activeParams;
    if (!client || !params || !connected || forbidden || !currentResult) {
      return Promise.resolve();
    }
    const controller = new AbortController();
    const current = () => runningRequest?.controller === controller;
    const unconfirmed = new Set(runningExtras);
    const revision = ++historyRevision;
    const promise = requestSessionListParams(client, params, current, {
      signal: controller.signal,
    })
      .then((active) => {
        if (active && current()) {
          adoptActive(active, unconfirmed, revision);
        }
      })
      .catch((error: unknown) => {
        if (!current() || controller.signal.aborted) {
          return;
        }
        if (isAccessDenied(error)) {
          denyAccess(error);
          return;
        }
        runningUnavailable = true;
      })
      .finally(() => {
        if (current()) {
          runningRequest = undefined;
          notify();
        }
      });
    runningRequest = { controller, promise };
    notify();
    return promise;
  }

  function load(
    client: GatewayBrowserClient | null,
    filters: SessionActivityFilters | null,
    reason: "query" | "refresh" | "retry" | "authority" | "reconnect" = "query",
    canEnsureSummaries = summariesAllowed,
    available = true,
  ): Promise<void> {
    summariesAllowed = available && canEnsureSummaries;
    if (!summariesAllowed) {
      resetSummaries();
    }
    if (!client || !filters) {
      resetQuery();
      notify();
      return Promise.resolve();
    }
    if (currentClient !== client || currentFilters?.personId !== filters.personId) {
      resolvedPersonId = undefined;
    }
    const query = {
      ...(filters.personId ? { involvingProfileId: filters.personId } : {}),
      ...(filters.query ? { search: filters.query } : {}),
      activeMinutes: timeFilterDays(filters.time) * 1440,
    };
    const queryKey = JSON.stringify(query);
    const sameQuery = currentClient === client && currentQueryKey === queryKey;
    const needsFilterComparison = !available || !pageActive || forbidden || !sameQuery;
    const sameFilters =
      needsFilterComparison &&
      currentClient === client &&
      JSON.stringify(currentFilters) === JSON.stringify(filters);
    const deferRead =
      available &&
      !pageActive &&
      (reason === "authority" ||
        reason === "reconnect" ||
        (sameFilters && requestState === "deferred" && reason !== "retry"));
    if (!available || deferRead) {
      if (!sameFilters) {
        resetQuery();
        currentClient = client;
        currentQueryKey = queryKey;
        currentFilters = filters;
      } else {
        suspendRequests();
      }
      if (deferRead) {
        connected = true;
        requestState = "deferred";
        forbidden = false;
        eventRefresh.schedule();
      }
      notify();
      return Promise.resolve();
    }
    const wasConnected = connected;
    connected = true;
    const admits = reason === "retry" || reason === "authority" || reason === "reconnect";
    if (sameFilters && forbidden && wasConnected && !admits) {
      return Promise.resolve();
    }
    if (sameQuery && pendingRequest && !admits) {
      if (reason === "refresh") {
        eventRefresh.schedule();
      }
      return pendingRequest.completion.promise;
    }
    if (reason === "query" && sameQuery && wasConnected && requestState !== "deferred") {
      void ensureSummaries();
      return Promise.resolve();
    }
    pendingRequest?.presentation.resolve();
    pendingRequest?.controller.abort();
    cancelSearchRefresh();
    eventRefresh.absorb();
    const pending = {
      initial: !currentResult || runningOnly || (!sameQuery && !sameFilters),
      controller: new AbortController(),
      completion: createDeferredCore(),
      presentation: createDeferredCore(),
    };
    runningRequest?.controller.abort();
    runningRequest = undefined;
    pendingRequest = pending;
    read = pending.presentation;
    void read.promise.catch(() => undefined);
    currentClient = client;
    currentQueryKey = queryKey;
    currentFilters = filters;
    requestState = reason === "retry" ? "retrying" : "loading";
    currentError = undefined;
    forbidden = false;
    if (!sameQuery) {
      runningUnavailable = false;
      historyRows.reset();
      resetSummaries();
      if (!sameFilters) {
        currentResult = undefined;
      }
    }
    const readRevision = ++historyRevision;
    notify();
    const current = () => pendingRequest === pending && !forbidden;
    const request = {
      source: "activity",
      excludeDock: true,
      rowMode: "compact",
      archived: "all",
      includeGlobal: true,
      includeUnknown: true,
      includeDerivedTitles: true,
      includeLastMessage: true,
      limit: 100,
      includePeople: true,
      excludeSubagents: true,
      excludeCron: true,
      excludeSystem: true,
      includeActivitySummary: true,
      sortBy: "activity",
      ...query,
    } as const;
    const { includePeople: _people, activeMinutes: _window, ...activeRequest } = request;
    activeParams = { ...activeRequest, activeOnly: true };
    const activeQuery = activeParams;
    // Entry, reconnect, retry and scope changes read Running beside Recent, never after it.
    const parallel = reason !== "refresh";
    let activeSettled: SessionsListResult | null | undefined;
    let historySettled = false;
    const history = requestSessionListParams(client, request, current, {
      signal: pending.controller.signal,
    })
      .then(async (result) => {
        if (!result || !current()) {
          return;
        }
        resolvedPersonId = result.involvingProfileId;
        historySettled = true;
        runningOnly = false;
        let listed: Set<string> | undefined;
        // Accepted running rows outside the period stay until Running confirms they ended,
        // through a reconnect too; a sharing or identity change starts over.
        const carried =
          sameQuery && reason !== "authority"
            ? (currentResult?.sessions ?? []).filter((row) => {
                if (!isSessionWorking(row)) {
                  return false;
                }
                listed ??= new Set(result.sessions.map(activityRowIdentity));
                return !listed.has(activityRowIdentity(row));
              })
            : [];
        if (reason !== "refresh") {
          runningLimit = undefined;
        }
        runningExtras = new Set(carried.map(activityRowIdentity));
        currentResult = reconcileSessionActivityRead(
          withMissingActiveSessions(result, carried),
          currentResult,
          historyRows,
          readRevision,
        );
        void ensureSummaries();
        if (parallel) {
          if (activeSettled) {
            adoptActive(activeSettled, new Set(runningExtras), readRevision);
          }
          notify();
          return;
        }
        if (!result.hasMore && carried.length === 0 && !runningUnavailable) {
          return;
        }
        notify();
        const active = await requestSessionListParams(client, activeQuery, current, {
          signal: pending.controller.signal,
        }).catch((error: unknown) => {
          if (isAccessDenied(error)) {
            throw error;
          }
          return null;
        });
        if (active === null && current()) {
          runningUnavailable = true;
          return;
        }
        if (!active || !current() || !currentResult) {
          return;
        }
        adoptActive(active, new Set(carried.map(activityRowIdentity)), readRevision);
      })
      .catch((error: unknown) => {
        if (pendingRequest === pending && !forbidden && !pending.controller.signal.aborted) {
          if (isAccessDenied(error)) {
            denyAccess(error);
          }
          currentError = formatUiError(error);
          pending.presentation.reject(error);
        }
      });
    const activeRead = parallel
      ? requestSessionListParams(client, activeQuery, current, {
          signal: pending.controller.signal,
        }).then(
          (active) => {
            if (!active || !current()) {
              return;
            }
            activeSettled = active;
            const running = active.sessions.filter(isSessionWorking);
            if (historySettled || currentResult) {
              adoptActive(active, new Set(runningExtras), readRevision);
            } else if (running.length > 0 && !filters.personId) {
              // A profile is admitted by Recent's people facet; the home needs no admission.
              currentResult = reconcileSessionActivityRead(
                {
                  ...active,
                  sessions: running,
                  hasMore: false,
                  totalCount: 0,
                },
                undefined,
                historyRows,
                readRevision,
              );
              runningUnavailable = false;
              runningLimit = active.hasMore
                ? { total: active.totalCount ?? active.sessions.length }
                : undefined;
              runningExtras = new Set(running.map(activityRowIdentity));
              runningOnly = true;
            }
            notify();
          },
          (error: unknown) => {
            if (!current() || pending.controller.signal.aborted) {
              return;
            }
            if (isAccessDenied(error)) {
              denyAccess(error);
              pending.presentation.reject(error);
              notify();
              return;
            }
            activeSettled = null;
            // An unfinished read is not an empty one: keep known rows and offer a retry.
            runningUnavailable = true;
            notify();
          },
        )
      : undefined;
    void Promise.all([history, activeRead]).finally(() => {
      if (pendingRequest === pending) {
        pendingRequest = undefined;
        requestState = "idle";
        notify();
      }
      pending.completion.resolve();
      pending.presentation.resolve();
    });
    return pending.completion.promise;
  }

  const lifecycleStops = observesPageLifecycle
    ? [
        listen(document, "visibilitychange", handlePageLifecycle),
        listen(globalThis, "pagehide", handlePageLifecycle),
        listen(globalThis, "pageshow", handlePageLifecycle),
      ]
    : [];
  function loading() {
    return connected && requestState !== "idle";
  }
  return {
    get read() {
      return read;
    },
    get resolvedPersonId() {
      return resolvedPersonId;
    },
    get result() {
      return currentResult;
    },
    get error() {
      return currentError;
    },
    get loading() {
      return loading();
    },
    get denied() {
      return forbidden;
    },
    get runningLimit() {
      return runningLimit;
    },
    get runningExtras() {
      return runningExtras;
    },
    get runningUnavailable() {
      return runningUnavailable;
    },
    /** Running arrived first; Recent for this scope is still being read. */
    get recentPending() {
      return runningOnly && requestState !== "idle" && !currentError;
    },
    get initialReadPending() {
      return pendingRequest?.initial === true;
    },
    get runningRetrying() {
      return runningRequest !== undefined;
    },
    retryRunning,
    get retrying() {
      return requestState === "retrying";
    },
    load,
    invalidate,
    retrySummary,
    canonicalLocation,
    locationForFilters,
    dispose() {
      for (const stop of lifecycleStops) {
        stop();
      }
      resetQuery();
    },
  };
}
