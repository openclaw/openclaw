import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { monotonicNow } from "../../../../src/shared/monotonic-time.ts";
import type { SessionsListResult } from "../../api/types.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { formatUiError } from "../format-error.ts";
import {
  isAgentDatabaseInspectionPendingError,
  isAwaitingGatewayFailure,
  resolveGatewayReadRetryDelayMs,
} from "../gateway-availability.ts";
import { isRetryableGatewayReadError } from "../gateway-errors.ts";
import { createSessionEventRefreshCoordinator } from "./event-refresh-coordinator.ts";
import { deliverToSessionListener } from "./listener-delivery.ts";
import { appendSessionResults } from "./reconcile.ts";
import {
  coalesceSessionRefresh,
  completeSessionRefreshWaiters,
  isForegroundReplacement,
  isSameSessionListQuery,
  prepareSessionRefreshOptions,
  retainSessionPaginationWindow,
  sessionListReadNeedsEventRefresh,
  negotiatedSessionList,
  type ManagedSessionList,
  type ManagedSessionListRefresh,
  type ObservedSessionList,
  type QueuedSessionRefresh,
  type SessionRefreshAttempt,
  type SessionListRead,
  type PrimarySessionListRead,
  type PrimarySessionListPresentation,
} from "./session-list-query.ts";
import type { SessionListRefreshHost } from "./session-refresh-types.ts";
import {
  buildSessionListParams,
  normalizeManagedSessionListQuery,
  requestSessionListWindow,
  sessionListQueryKey,
  sessionListRequestKey,
} from "./session-requests.ts";
import type { createSessionRosterObservations } from "./session-roster-observations.ts";
import type {
  SessionListScope,
  SessionListSnapshot,
  SessionRefreshOptions,
} from "./session-types.ts";

export function getManagedSessionList(
  lists: Map<string, ManagedSessionList>,
  scope: SessionListScope,
  refresh: (entry: ManagedSessionList, isCurrent: () => boolean) => Promise<void>,
): ManagedSessionList {
  const key = sessionListQueryKey(scope);
  const current = lists.get(key);
  if (current) {
    return current;
  }
  const query = normalizeManagedSessionListQuery(scope);
  const entry: ManagedSessionList = {
    key,
    query,
    scope: Object.freeze({ ...scope }),
    retainedLimit: query.limit,
    receivedKeys: new Set(),
    startupRetryAttempt: 0,
    deniedConnectionEpoch: null,
    readGeneration: 0,
    readRevision: 0,
    connectionEpoch: null,
    snapshot: { result: null, agentId: null, loading: false, error: null },
    retainSnapshot: false,
    listeners: new Set(),
    coordinator: createSessionEventRefreshCoordinator({
      active: false,
      refresh: (isCurrent) => refresh(entry, isCurrent),
    }),
    pending: null,
    reads: new Set(),
    queued: null,
  };
  lists.set(key, entry);
  return entry;
}

export function publishManagedList(
  entry: ObservedSessionList,
  snapshot: SessionListSnapshot,
  isCurrent: () => boolean = () => true,
): void {
  entry.snapshot = snapshot;
  for (const listener of entry.listeners) {
    if (!isCurrent() || entry.snapshot !== snapshot) {
      return;
    }
    deliverToSessionListener(() => listener(snapshot));
  }
}

export function createSessionManagedListRefresh(
  host: SessionListRefreshHost,
  {
    managedLists,
    open,
    observations,
    nextRevision,
    isPageActive,
    publishPrimary,
    release,
    primary,
  }: {
    managedLists: ReadonlyMap<string, ManagedSessionList>;
    open: (scope: SessionListScope) => ManagedSessionList;
    observations: Pick<
      ReturnType<typeof createSessionRosterObservations>,
      "accept" | "stageObservedRows" | "mergeRows" | "rowRevision"
    >;
    nextRevision: () => number;
    isPageActive: (entry?: ManagedSessionList) => boolean;
    publishPrimary: (result: SessionsListResult | null, transcriptOnly?: boolean) => void;
    release: (entry: ManagedSessionList) => void;
    primary: {
      demanded: () => boolean;
      prepare: (
        read: SessionListRead,
        options: SessionRefreshOptions,
        bootstrap: boolean,
        isErrorCurrent: (() => boolean) | undefined,
      ) => PrimarySessionListPresentation;
      retirePublication: () => void;
      absorb: () => boolean;
      retry: (delayMs: number) => void;
      options: (agentId?: string | null) => SessionRefreshOptions;
    };
  },
) {
  let primaryRead: PrimarySessionListRead | null = null;
  let queuedPrimary: QueuedSessionRefresh | null = null;
  let requestedRoster = false;
  let primaryRetryAttempt = 0;
  let primaryRetryQuery: SessionRefreshOptions | undefined;
  const readIsCurrent = (read: SessionListRead) =>
    managedLists.get(read.entry.key) === read.entry && host.connection.isCurrent(read.scope);
  const ownsManagedRead = (read: SessionListRead) =>
    readIsCurrent(read) && read.revision === read.entry.readRevision;
  const managedIsCurrent = (read: SessionListRead) =>
    ownsManagedRead(read) &&
    (!read.params.pageSize ||
      (read.generation === read.entry.readGeneration &&
        isPageActive(read.entry) &&
        read.entry.listeners.size > 0));

  const acceptManaged = (
    read: SessionListRead,
    response: SessionsListResult,
    result: SessionsListResult | null,
  ) => {
    const entry = read.entry;
    const next = read.managed!.refresh;
    const requestParams = read.params;
    if (
      next.append &&
      response.hasMore &&
      (response.nextOffset ?? (requestParams.offset ?? 0) + response.sessions.length) <=
        (requestParams.offset ?? 0)
    ) {
      throw new Error("Session list pagination did not advance.");
    }
    const previous = entry.snapshot.result;
    const agentId = entry.query.agentId;
    const observed = observations.accept(result, entry.snapshot, agentId);
    const nextResult =
      observed && next.append && requestParams.offset && previous
        ? appendSessionResults(previous, observed)
        : observed;
    if (
      sessionListReadNeedsEventRefresh(
        previous,
        result,
        nextResult,
        read.revision,
        entry.scope,
        observations.rowRevision,
      )
    ) {
      entry.coordinator.schedule(next.transcriptOnly);
    }
    const appending = Boolean(next.append && requestParams.offset && previous);
    const receivedKeys = new Set(appending ? entry.receivedKeys : []);
    for (const row of response.sessions) {
      receivedKeys.add(row.key);
    }
    const totalCount =
      response.totalCount ?? (appending ? entry.snapshot.pagination?.totalCount : undefined);
    const pageEnd = (response.offset ?? requestParams.offset ?? 0) + response.sessions.length;
    const hasMore =
      response.nextOffset !== null &&
      (response.hasMore ?? (totalCount !== undefined && pageEnd < totalCount));
    const pagination = {
      prefixSampledAt: !requestParams.offset ? response.ts : undefined,
      count: receivedKeys.size,
      totalCount,
      hasMore,
      nextOffset: response.nextOffset ?? (hasMore ? pageEnd : null),
    };
    const decorated = host.decorate(nextResult, entry);
    if (decorated) {
      entry.retainedLimit = retainSessionPaginationWindow(
        { ...entry.scope, limit: entry.retainedLimit },
        requestParams.offset,
        response,
        decorated,
        host.snapshot(),
      ).limit;
    }
    const notifyObserved = observations.stageObservedRows(
      observed?.sessions ?? [],
      read.scope,
      agentId,
      undefined,
      false,
    );
    if (!next.append) {
      entry.failedReplacement = false;
    }
    entry.receivedKeys = receivedKeys;
    entry.connectionEpoch = read.scope.epoch;
    entry.startupRetryAttempt = 0;
    entry.coordinator.acceptWindowExpiry(read.expiry, next.append);
    const snapshot: SessionListSnapshot = {
      readSucceeded: true,
      pagination,
      result: decorated,
      agentId: agentId ?? null,
      loading: false,
      error: null,
    };
    entry.snapshot = snapshot;
    const current = host.readState();
    const merged = observations.mergeRows(
      current.result,
      decorated?.sessions ?? [],
      current.agentId,
      agentId,
    );
    if (merged !== current.result) {
      publishPrimary(merged, next.transcriptOnly);
    }
    if (readIsCurrent(read) && entry.snapshot === snapshot) {
      publishManagedList(entry, snapshot, () => readIsCurrent(read));
    }
    notifyObserved();
  };

  const execute = async (read: SessionListRead) => {
    const entry = read.entry;
    let result: SessionsListResult | null = null;
    let failure: { error: unknown } | undefined;
    const hasDemand = () =>
      read.managed
        ? managedIsCurrent(read)
        : [...read.primary].some((consumer) => consumer.presentation?.isCurrent() !== false);
    try {
      const window = await requestSessionListWindow(
        read.scope.client,
        read.params,
        () => readIsCurrent(read) && hasDemand(),
      );
      const response = window?.result ?? null;
      read.expiry = window?.expiry;
      if (readIsCurrent(read) && (read.managed || hasDemand())) {
        entry.reads.delete(read);
        if (read.managed && !managedIsCurrent(read)) {
          if (ownsManagedRead(read) && entry.listeners.size > 0) {
            entry.coordinator.schedule(read.managed.refresh.transcriptOnly);
          }
          publishManagedList(entry, { ...entry.snapshot, loading: false }, () =>
            readIsCurrent(read),
          );
        } else {
          if (!response && read.managed) {
            throw new Error("The session query did not return a result. Try again.");
          }
          result = host.reconcileList(
            response,
            read.revision,
            read.params.agentId,
            read.params.archived,
          );
          if (read.managed && response) {
            acceptManaged(read, response, result);
          }
        }
      }
    } catch (error) {
      failure = { error };
      if (read.managed && ownsManagedRead(read)) {
        if (!read.managed.refresh.append) {
          entry.failedReplacement = true;
        }
        if (error instanceof GatewayProtocolRequestError && error.gatewayCode === "FORBIDDEN") {
          entry.deniedConnectionEpoch = read.scope.epoch;
        }
        const startupPending = isAgentDatabaseInspectionPendingError(error);
        if (startupPending) {
          entry.coordinator.scheduleRetry(
            resolveGatewayReadRetryDelayMs(error, entry.startupRetryAttempt++),
            Boolean(read.managed.refresh.transcriptOnly),
          );
        } else {
          entry.startupRetryAttempt = 0;
        }
        publishManagedList(
          entry,
          {
            ...entry.snapshot,
            loading: false,
            error: isAwaitingGatewayFailure(error, host.snapshot()) ? null : formatUiError(error),
            readSucceeded: false,
            retryableError: isRetryableGatewayReadError(error, "sessions.list"),
            startupPending,
          },
          () => readIsCurrent(read),
        );
      }
    } finally {
      entry.reads.delete(read);
      read.managed?.finishWindowRead(failure?.error);
      for (const consumer of read.primary) {
        consumer.presentation?.finishWindowRead(failure?.error);
        const current = consumer.presentation?.isCurrent() === true;
        if (current) {
          if (isAgentDatabaseInspectionPendingError(failure?.error)) {
            primaryRetryQuery = consumer.options;
            primary.retry(resolveGatewayReadRetryDelayMs(failure?.error, primaryRetryAttempt++));
          } else {
            primaryRetryAttempt = 0;
          }
        }
        const attempt = consumer.presentation?.accept(result, failure) ?? null;
        if (primaryRead === consumer) {
          primaryRead = null;
        }
        if (consumer.queued) {
          completeSessionRefreshWaiters(
            consumer.queued,
            Promise.resolve(attempt),
            attempt === null && host.connection.isCurrent(read.scope) ? queuedPrimary : null,
            consumer.snapshot,
          );
        }
        consumer.completion.resolve(attempt);
      }
      const managed = read.managed;
      if (managed) {
        const queued = entry.queued;
        if (readIsCurrent(read) && isPageActive(entry) && queued && !queued.background) {
          entry.queued = null;
          admit(entry, queued, managed.completion);
        } else {
          if (entry.pending === managed) {
            entry.pending = null;
          }
          managed.completion.resolve();
          if (queued?.background && readIsCurrent(read)) {
            entry.coordinator.schedule(queued.transcriptOnly);
          }
        }
      }
      release(entry);
      resumePrimary();
    }
  };

  const admit = (
    entry: ManagedSessionList,
    refresh?: ManagedSessionListRefresh,
    completion?: ReturnType<typeof createDeferredCore<void>>,
    consumer?: PrimarySessionListRead,
    bootstrap = false,
    isErrorCurrent?: () => boolean,
  ): SessionListRead | null => {
    const scope = host.connection.capture();
    if (!scope) {
      completion?.resolve();
      consumer?.completion.resolve(null);
      return null;
    }
    const query = consumer
      ? buildSessionListParams(consumer.options)
      : {
          ...entry.query,
          limit: refresh?.append ? entry.query.limit : entry.retainedLimit,
          ...(refresh?.append && refresh.offset !== undefined ? { offset: refresh.offset } : {}),
        };
    const params = negotiatedSessionList(query, host.snapshot());
    const key = sessionListRequestKey(params);
    let read = [...entry.reads].find(
      (candidate) =>
        candidate.scope.epoch === scope.epoch &&
        candidate.generation === entry.readGeneration &&
        sessionListRequestKey(candidate.params) === key &&
        (!refresh?.invalidated || !candidate.managed) &&
        (!consumer ||
          candidate.managed ||
          [...candidate.primary].some((current) => current.presentation?.isCurrent() === true)),
    );
    const fresh = !read;
    if (!read) {
      read = {
        entry,
        issuedAt: monotonicNow(),
        params,
        scope,
        revision: nextRevision(),
        generation: entry.readGeneration,
        primary: new Set(),
      };
      entry.reads.add(read);
    }
    if (refresh && completion) {
      if (!refresh.append) {
        const independent = entry.coordinator.absorb();
        refresh.transcriptOnly &&= !independent;
      }
      read.managed = {
        refresh,
        completion,
        finishWindowRead: entry.coordinator.beginWindowRead(
          read.issuedAt,
          () => managedIsCurrent(read),
          refresh.append,
        ),
      };
      entry.pending = read.managed;
      entry.readRevision = read.revision;
      entry.deniedConnectionEpoch = null;
      publishManagedList(entry, { ...entry.snapshot, loading: true, error: null }, () =>
        readIsCurrent(read),
      );
    }
    if (consumer) {
      read.primary.add(consumer);
      consumer.presentation = primary.prepare(read, consumer.options, bootstrap, isErrorCurrent);
    }
    if (fresh) {
      void execute(read);
    }
    return read;
  };

  const admitPrimary = (
    request?: SessionRefreshOptions | "event",
    bootstrap = false,
    isErrorCurrent?: () => boolean,
  ): Promise<SessionRefreshAttempt | null> => {
    const explicitOptions = request === "event" ? primary.options() : request;
    if (
      primaryRead ||
      (!explicitOptions &&
        (!queuedPrimary || (queuedPrimary.requiresRoster && !primary.demanded())))
    ) {
      return Promise.resolve(null);
    }
    const snapshot = host.snapshot();
    const queued =
      explicitOptions &&
      !isForegroundReplacement(explicitOptions) &&
      typeof queuedPrimary?.intent === "function"
        ? null
        : queuedPrimary;
    const options =
      explicitOptions ??
      (typeof queued!.intent === "function" ? primary.options(queued!.intent()) : queued!.options);
    const acceptedBootstrap = explicitOptions ? bootstrap : (queued?.bootstrap ?? false);
    const prepared = prepareSessionRefreshOptions(options, snapshot);
    const matchesQuery = (requested: SessionRefreshOptions) =>
      isSameSessionListQuery(prepareSessionRefreshOptions(requested, snapshot), prepared, false);
    const acceptedErrorCurrent =
      !explicitOptions && queued && matchesQuery(queued.errorOwner.options)
        ? queued.errorOwner.isCurrent
        : isErrorCurrent;
    if (queued) {
      queuedPrimary = null;
    }
    requestedRoster = false;
    if (!options.append) {
      const independent = primary.absorb();
      if (request === "event" || options.transcriptOnly) {
        const canResumeScheduled = (other: SessionRefreshOptions) =>
          !other.transcriptOnly && (request === "event" || matchesQuery(other));
        prepared.transcriptOnly =
          !(independent && canResumeScheduled(primary.options())) &&
          !(primaryRetryQuery && canResumeScheduled(primaryRetryQuery)) &&
          !queued?.completions.some(
            ({ options: other }) => !other.transcriptOnly && matchesQuery(other),
          );
      }
      primaryRetryQuery = undefined;
    }
    const consumer: PrimarySessionListRead = {
      options: prepared,
      completion: createDeferredCore(),
      queued,
      snapshot,
    };
    primaryRead = consumer;
    admit(open(prepared), undefined, undefined, consumer, acceptedBootstrap, acceptedErrorCurrent);
    return consumer.completion.promise;
  };
  const resumePrimary = () => {
    const next = queuedPrimary;
    if (next?.requiresRoster && !primary.demanded()) {
      next.completions = next.completions.filter((waiter) => {
        if (!waiter.requiresRoster) {
          return true;
        }
        waiter.complete(null);
        return false;
      });
      return;
    }
    if (!next || primaryRead) {
      return;
    }
    const client = host.snapshot().client;
    // Sends wait for a settings change to reconcile, so it cannot wait for the pane to be ready.
    const foreground =
      next.completions.some((waiter) => waiter.reconcile) ||
      (next.bootstrap && client && pendingReconnectReply(client)
        ? requestedRoster
        : next.foreground);
    if (next.intent !== "explicit" && !foreground) {
      void host.background(next, () => admitPrimary());
    } else {
      void admitPrimary();
    }
  };
  const refreshPrimary = (
    options: SessionRefreshOptions,
    bootstrap = false,
    isErrorCurrent?: () => boolean,
    intent: QueuedSessionRefresh["intent"] = "explicit",
    {
      foreground = false,
      requiresRoster = false,
    }: { foreground?: boolean; requiresRoster?: boolean } = {},
  ): Promise<SessionRefreshAttempt | null> => {
    if (!host.connection.capture()) {
      return Promise.resolve(null);
    }
    if (
      options.transcriptOnly &&
      primaryRead?.presentation?.isCurrent() &&
      isSameSessionListQuery(
        primaryRead.options,
        prepareSessionRefreshOptions(options, host.snapshot()),
        false,
      )
    ) {
      return primaryRead.completion.promise;
    }
    if (primaryRead || intent !== "explicit") {
      const completion =
        requiresRoster && !primary.demanded()
          ? null
          : createDeferredCore<SessionRefreshAttempt | null>();
      queuedPrimary = coalesceSessionRefresh(
        queuedPrimary,
        {
          options,
          errorOwner: { options, isCurrent: isErrorCurrent },
          intent,
          foreground,
          bootstrap,
          requiresRoster,
          completions: completion
            ? [
                {
                  options,
                  requiresRoster,
                  reconcile: intent === "reconcile",
                  complete: completion.resolve,
                },
              ]
            : [],
        },
        host.snapshot(),
      );
      if (isForegroundReplacement(options) && isForegroundReplacement(queuedPrimary.options)) {
        primary.retirePublication();
      }
      resumePrimary();
      return completion?.promise ?? Promise.resolve(null);
    }
    const hasOverrides = Object.entries(options).some(
      ([key, value]) => key !== "force" && key !== "backgroundHydrate" && value !== undefined,
    );
    if (host.readState().result && !options.force && !hasOverrides) {
      return Promise.resolve({
        options,
        matchesRequestedQuery: true,
        result: host.readState().result,
        outcome: { status: "refreshed" },
      });
    }
    if (isForegroundReplacement(options)) {
      primary.retirePublication();
    }
    return admitPrimary(options, bootstrap, isErrorCurrent);
  };

  const refreshManaged = (
    entry: ManagedSessionList,
    request: ManagedSessionListRefresh,
  ): Promise<void> => {
    let refresh = request;
    const scope = host.connection.capture();
    if (!scope || (refresh.background && entry.deniedConnectionEpoch === scope.epoch)) {
      return Promise.resolve();
    }
    if (entry.pending && entry.readRevision === 0 && !refresh.background) {
      refresh = { append: false, invalidated: true };
    } else if (refresh.append && refresh.offset === undefined) {
      if (entry.pending) {
        return entry.pending.completion.promise;
      }
      const { pagination, result } = entry.snapshot;
      const page = pagination ?? result;
      if (!page || entry.failedReplacement) {
        refresh = { append: false };
      } else if (page.hasMore && page.nextOffset !== null) {
        refresh = { append: true, offset: page.nextOffset ?? result?.sessions.length };
      } else {
        return Promise.resolve();
      }
    }
    if (entry.pending) {
      if (refresh.append && !entry.snapshot.loading && !entry.queued) {
        entry.queued = refresh;
      }
      if (
        refresh.invalidated &&
        (!refresh.background || !entry.queued || entry.queued.background)
      ) {
        entry.readGeneration += 1;
        entry.queued = refresh;
      }
      return entry.pending.completion.promise;
    }
    if (
      (refresh.background &&
        !refresh.invalidated &&
        !refresh.append &&
        entry.connectionEpoch === scope.epoch) ||
      (refresh.append && !entry.snapshot.result)
    ) {
      return Promise.resolve();
    }
    if (!refresh.append) {
      entry.queued = null;
    }
    const completion = createDeferredCore();
    admit(entry, refresh, completion);
    return completion.promise;
  };
  return {
    refresh(
      this: void,
      entry: ManagedSessionList,
      refresh: ManagedSessionListRefresh,
      isCurrent: () => boolean = () => true,
    ): Promise<void> {
      entry.retainSnapshot = true;
      if (!refresh.background || entry.pending) {
        return refreshManaged(entry, refresh);
      }
      if (!entry.queued || (refresh.invalidated && entry.queued.background)) {
        entry.queued = refresh;
      }
      return host.background(entry, async () => {
        if (isCurrent() && managedLists.get(entry.key) === entry && entry.listeners.size > 0) {
          const queued = entry.queued ?? refresh;
          if (!isPageActive(entry)) {
            entry.coordinator.setActive(false, queued);
            return;
          }
          entry.queued = null;
          await refreshManaged(entry, queued);
        }
      });
    },
    refreshPrimary,
    primaryDemandChanged() {
      requestedRoster =
        primary.demanded() &&
        (queuedPrimary?.requiresRoster === true || !host.connection.capture());
      resumePrimary();
    },
    get pendingPrimaryOptions() {
      return primaryRead?.presentation?.isCurrent() ? primaryRead.options : undefined;
    },
    replacePrimary() {
      primaryRetryAttempt = 0;
      primaryRetryQuery = undefined;
      primary.retirePublication();
      primaryRead = null;
    },
    resetPrimary() {
      primaryRetryAttempt = 0;
      primaryRetryQuery = undefined;
      primaryRead = null;
      queuedPrimary?.completions.forEach(({ complete }) => complete(null));
      queuedPrimary = null;
    },
    async refreshEvent(isCurrent: () => boolean) {
      const scope = host.connection.capture();
      for (let request = primaryRead; request && isCurrent(); request = primaryRead) {
        await request.completion.promise;
      }
      if (scope && host.connection.isCurrent(scope) && isCurrent() && !queuedPrimary) {
        if (!isPageActive() || !primary.demanded()) {
          return false;
        }
        await admitPrimary("event");
      }
      return true;
    },
  };
}
