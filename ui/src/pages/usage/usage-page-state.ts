import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { createStore, onCleanup } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionsUsageResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { watchAgentScope } from "../../lib/agents/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import { GatewayPageBinding, type GatewayPageChange } from "../../lib/gateway-page-binding.ts";
import { createPageRequest, type PageReadResult } from "../../lib/page-request.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { projectMutableSource } from "../../lib/reactive/projection.ts";
import type { SessionUsageQuery } from "../../lib/sessions/usage.ts";
import { isUsageCacheIncomplete, resolveUsagePublication } from "./cache-status.ts";
import { createCreatorBreakdown } from "./creator-breakdown.ts";
import { createCreatorModelScope, type CreatorModel } from "./creator-model.ts";
import { createUsageExportRequest } from "./export.ts";
import {
  createDefaultUsageDateRange,
  DEFAULT_USAGE_SESSION_SORT,
  toggleUsageRangeSelection,
} from "./helpers.ts";
import { createProviderUsageLoader } from "./provider-usage-load.ts";
import { UsageRefreshPolicy } from "./refresh-policy.ts";
import { requestUsageSnapshot } from "./request-usage-snapshot.ts";
import { createUsageDetails, resolveUsageConversationTarget } from "./usage-details.ts";
import { isUsageAwaitingFirstReport } from "./usage-overview-facts.ts";
import type {
  UsageDetailPresentation,
  UsagePresentation,
  UsageDisplayState,
  UsageFilterState,
  UsageRouteData,
  UsageSessionEntry,
} from "./usage-state-types.ts";

export function createUsagePage(context: ApplicationContext) {
  let publish = () => {};
  const notify = () => {
    creatorModels.reconcile();
    creatorBreakdown.reconcile();
    publish();
  };
  let rankingFreshness = 0;
  let pendingRefresh = false;

  let usageSnapshot: {
    connectionEpoch: object;
    query: SessionUsageQuery;
    result: SessionsUsageResult | null;
    creatorRanking: SessionsUsageResult["aggregates"]["byCreator"];
  } | null = null;
  let usageError: string | null = null;
  let latestUsageRead: { query: SessionUsageQuery; querySubmission: boolean } | null = null;
  let filters: Omit<UsageFilterState, "selectedSessions"> = {
    ...createDefaultUsageDateRange(),
    scope: "family",
    creatorKey: null,
    selectedDays: [],
    query: "",
    queryDraft: "",
    timeZone: "local",
  };
  let display: Omit<UsageDisplayState, keyof UsagePresentation["display"]> = {
    sessionSort: DEFAULT_USAGE_SESSION_SORT.sort,
    sessionSortDir: DEFAULT_USAGE_SESSION_SORT.sortDirection,
  };
  const [presentation, setPresentation] = createStore<UsagePresentation>({
    display: {
      chartMode: "tokens",
      dailyChartMode: "by-provider",
      contextExpanded: false,
      headerPinned: false,
    },
    detail: {
      timeSeriesMode: "per-turn",
      timeSeriesBreakdownMode: "by-type",
      timeSeriesCursorStart: null,
      timeSeriesCursorEnd: null,
    },
  });
  let usageSelectedSessions: string[] = [];
  let usageOffset = 0;
  let selectedSession: UsageSessionEntry | null = null;
  let usageAgentId: string | null = null;
  let manualRefreshQuery: SessionUsageQuery | null = null;
  const timers: { dateDebounceTimer: number | null; queryDebounceTimer: number | null } = {
    dateDebounceTimer: null,
    queryDebounceTimer: null,
  };
  let connectionEpoch: object = {};
  let usageUpdatedAt = 0;
  const acknowledgedUsageFailures = new WeakSet<
    ReturnType<typeof resolveUsagePublication>["failures"][number]
  >();
  let routeDataInitialized = false;
  let routeDataEnabled = true;
  const routeRead = Promise.withResolvers<PageReadResult>();
  let dateRead: PromiseWithResolvers<PageReadResult> | null = null;
  const refreshPolicy = new UsageRefreshPolicy({
    isSessionLoading: usageLoading,
    isProviderLoading: () => providerUsage.pending,
    hasUsableReport: () => !usageAwaitingFirstReport(),
    reload: ({ sessions, provider, manual }) => {
      if (manual) {
        usageUpdatedAt = usagePublication().updatedAt;
        clearDebounce("dateDebounceTimer");
      }
      const sessionKey =
        manual && usageSelectedSessions.length === 1 ? usageSelectedSessions[0] : undefined;
      return Promise.all([
        sessions &&
          loadUsage({
            refreshSessionKey: sessionKey,
            refresh: manual && manualRefreshPending() ? "manual" : "automatic",
          }),
        provider && providerUsage.load(),
      ]).then(() => undefined);
    },
    onIncompleteUsageExhausted: notify,
  });
  const gateway = new GatewayPageBinding(notify, {
    getGateway: () => context.gateway,
    onIdentityChange: resetForClientChange,
    invalidateRequests: (change) => {
      if (change.snapshot.phase === "connected") {
        return;
      }
      refreshPolicy.interrupt();
      manualRefreshQuery = null;
      usageRequest.reset();
      providerUsage.cancel();
      details.cancel();
    },
    onSnapshot: handleGatewaySnapshot,
    onPageActivation: () => void refreshPolicy.request("focus"),
  });
  const observeAgentScope = watchAgentScope((scopeId) => {
    if (routeDataInitialized && usageAgentId !== scopeId) {
      usageAgentId = scopeId;
      setFilters({ creatorKey: null });
      clearSelectionsAndDetails();
      void refreshPolicy.request("manual");
    }
    notify();
  });

  const creatorModels = createCreatorModelScope(notify, {
    client: () => (gateway.connected && canReadUsage() ? gateway.client : null),
    currentQuery,
    isCurrent: (query) => isCurrentQuery(query, "ranking"),
    freshness: () => rankingFreshness,
    gateOpen: () =>
      Boolean(
        usageSnapshot?.result &&
        isCurrentQuery(usageSnapshot.query, "ranking") &&
        (usageSnapshot.connectionEpoch === connectionEpoch || !usageRequest.pending),
      ),
    primaryLoading: usageLoading,
  });

  function incompleteReport(result: SessionsUsageResult) {
    return Boolean(result.partial || (result.cacheStatus && result.cacheStatus.status !== "fresh"));
  }

  function acceptReport(query: SessionUsageQuery, result: SessionsUsageResult | null) {
    const previous = usageSnapshot;
    const groups = result?.aggregates.byCreator;
    let creatorRanking =
      groups?.length && (groups.length > 1 || query.creatorKey) ? groups : undefined;
    if (
      !creatorRanking &&
      result &&
      incompleteReport(result) &&
      previous?.connectionEpoch === connectionEpoch &&
      isCurrentQuery(previous.query, "ranking", query)
    ) {
      creatorRanking = previous.creatorRanking;
    }
    usageSnapshot = { connectionEpoch, query, result, creatorRanking };
  }

  function breakdownAvailability() {
    if (
      filters.selectedDays.length ||
      usageSelectedSessions.length ||
      !gateway.connected ||
      usageSnapshot?.connectionEpoch !== connectionEpoch ||
      !usageSnapshot.result ||
      !isCurrentQuery(usageSnapshot.query, "ranking")
    ) {
      return "unavailable";
    }
    return incompleteReport(usageSnapshot.result) ? "incomplete" : "ready";
  }

  const creatorBreakdown = createCreatorBreakdown(notify, {
    client: () => gateway.client,
    canRead: () => canReadUsage(),
    currentQuery,
    freshness: () => rankingFreshness,
    onAccessLoss: applyUsageError,
    currentReport: ({ key, query }) => {
      const availability = breakdownAvailability();
      if (
        creatorModels.read() ||
        availability === "unavailable" ||
        !isCurrentQuery(query, "ranking")
      ) {
        return undefined;
      }
      if (availability === "incomplete") {
        return "incomplete";
      }
      const total = usageSnapshot?.creatorRanking?.find((creator) => creator.key === key)?.totals
        .totalTokens;
      if (!total || total <= 0) {
        return undefined;
      }
      return {
        total,
        overview:
          usageSnapshot?.query.creatorKey === key ? (usageSnapshot.result ?? undefined) : undefined,
      };
    },
  });

  const usageRequest = createPageRequest(notify, {
    task: async (
      {
        client,
        query,
        refreshSessionKey,
      }: {
        client: GatewayBrowserClient;
        query: SessionUsageQuery;
        refreshSessionKey?: string;
      },
      { signal },
    ) => {
      refreshPolicy.beginSessionsLoad();
      return {
        query,
        refreshSessionKey,
        snapshot: await requestUsageSnapshot(client, query, signal),
      };
    },
    onComplete: (value) => {
      const snapshot = value.snapshot;
      const current = isCurrentQuery(value.query);
      if (current && snapshot.ok) {
        const result = snapshot.value;
        const refreshSummary = usageSnapshot?.result?.updatedAt !== result.updatedAt;
        acceptReport(value.query, result);
        usageError = null;
        if (pendingRefresh) {
          rankingFreshness++;
          pendingRefresh = false;
        }
        const sessionKey =
          usageSelectedSessions.length === 1 ? usageSelectedSessions[0] : undefined;
        if (sessionKey) {
          selectedSession = result.overview?.selectedRows[0] ?? selectedSession;
          details.load(sessionKey, value.refreshSessionKey === sessionKey, refreshSummary);
        }
      } else if (current && !snapshot.ok) {
        applyUsageError(snapshot.error.cause);
      }
      refreshPolicy.markSessionsLoaded(
        current && snapshot.ok && !usageCacheIncomplete() ? Date.now() : null,
      );
      void refreshPolicy.flushPending();
    },
    onError: (error) => {
      applyUsageError(error);
      refreshPolicy.markSessionsLoaded(null);
      void refreshPolicy.flushPending();
    },
  });

  const usageExportRequest = createUsageExportRequest(notify, gateway, currentQuery, usageResult);

  const details = createUsageDetails(
    notify,
    gateway,
    currentQuery,
    () =>
      selectedSession
        ? [...(usageRosterResult()?.sessions ?? []), selectedSession]
        : (usageRosterResult()?.sessions ?? []),
    () => {
      setPresentation((draft) => {
        draft.detail.timeSeriesCursorStart = null;
        draft.detail.timeSeriesCursorEnd = null;
      });
    },
  );

  function setRouteData(data: UsageRouteData | undefined): void {
    applyRouteData(data);
    if (
      !routeDataEnabled &&
      routeDataInitialized &&
      gateway.client &&
      gateway.connected &&
      !usageLoading()
    ) {
      void loadUsage();
      void providerUsage.load();
    }
    notify();
  }

  function applyRouteData(data: UsageRouteData | undefined) {
    if (!data) {
      return;
    }
    routeDataInitialized = true;
    routeRead.resolve(null);
    if (!routeDataEnabled) {
      return;
    }
    if (!gateway.isRouteDataCurrent(data)) {
      routeDataEnabled = false;
      return;
    }
    const currentAgentId = context.agentSelection.state.scopeId;
    if (data.query.agentId !== currentAgentId) {
      usageAgentId = currentAgentId;
      clearSelectionsAndDetails();
      resetProviderUsage();
      void refreshPolicy.request("manual");
      return;
    }

    const { startDate, endDate, scope, timeZone, creatorKey } = data.query;
    setFilters({ startDate, endDate, scope, timeZone, creatorKey: creatorKey ?? null });
    usageAgentId = data.query.agentId;
    acceptReport(currentQuery(), data.result);
    refreshPolicy.markSessionsLoaded(usageCacheIncomplete() ? null : data.loadedAtMs);
    void providerUsage.load();
    usageError = data.error;
    const preloadUpdatedAt = resolveUsagePublication(
      data.gatewaySnapshot.usagePublications,
      currentQuery().agentId,
    ).updatedAt;
    if (usagePublication().committedAt > preloadUpdatedAt) {
      void refreshPolicy.request("publication");
    }
    void refreshPolicy.flushPending();
  }

  function resetForClientChange() {
    pendingRefresh = false;
    clearDebounce("dateDebounceTimer");
    manualRefreshQuery = null;
    usageRequest.reset();
    if (routeDataInitialized) {
      routeDataEnabled = false;
    }
    usageSnapshot = null;
    creatorModels.select(undefined);
    providerUsage.cancel();
    resetProviderUsage();
    usageError = null;
    usageAgentId = context.agentSelection.state.scopeId;
    setFilters({ creatorKey: null });
    clearSelectionsAndDetails();
  }

  function resetProviderUsage() {
    providerUsage.reset();
    refreshPolicy.resetPayload();
  }

  const providerUsage = createProviderUsageLoader({
    client: () => (gateway.connected && canReadUsage() ? gateway.client : null),
    epoch: () => connectionEpoch,
    isCurrent: (epoch) => epoch === connectionEpoch,
    onResult: () => refreshPolicy.markProviderLoaded(providerUsage.incomplete ? null : Date.now()),
    onSettled: () => {
      void refreshPolicy.flushPending();
      notify();
    },
  });

  function usagePublication() {
    return resolveUsagePublication(gateway.snapshot?.usagePublications, currentQuery().agentId);
  }

  function usageRefreshFailed(): boolean {
    return usagePublication().failures.some((receipt) => !acknowledgedUsageFailures.has(receipt));
  }

  function usageCacheIncomplete(): boolean {
    return isUsageCacheIncomplete(usageResult()?.cacheStatus, usageResult("calendar")?.cacheStatus);
  }

  function usageAwaitingFirstReport(): boolean {
    return (
      usageCacheIncomplete() &&
      isUsageAwaitingFirstReport({
        totals: usageResult()?.totals ?? null,
        sessions: usageRosterResult()?.sessions ?? [],
        costDaily: usageResult("calendar")?.aggregates?.costDaily ?? [],
      })
    );
  }

  function currentQuery(): SessionUsageQuery {
    return {
      startDate: filters.startDate,
      endDate: filters.endDate,
      scope: filters.scope,
      timeZone: filters.timeZone,
      agentId: normalizeLowercaseStringOrEmpty(usageAgentId ?? "") || undefined,
      creatorKey: filters.creatorKey ?? undefined,
      query: filters.query,
      selectedDays: filters.selectedDays,
      selectedSessions: usageSelectedSessions,
      offset: usageOffset,
      sort: display.sessionSort,
      sortDirection: display.sessionSortDir,
    };
  }

  function isCurrentQuery(
    query: SessionUsageQuery,
    projection: "all" | "roster" | "calendar" | "filterOptions" | "ranking" = "all",
    current = currentQuery(),
  ): boolean {
    return (
      query.startDate === current.startDate &&
      query.endDate === current.endDate &&
      query.scope === current.scope &&
      query.timeZone === current.timeZone &&
      query.agentId === current.agentId &&
      query.creatorKey === current.creatorKey &&
      (projection === "filterOptions" || query.query === current.query) &&
      (projection === "calendar" ||
        JSON.stringify(query.selectedDays) === JSON.stringify(current.selectedDays)) &&
      (projection === "roster" ||
        JSON.stringify(query.selectedSessions) === JSON.stringify(current.selectedSessions)) &&
      (projection === "calendar" ||
        projection === "filterOptions" ||
        projection === "ranking" ||
        (query.offset === current.offset &&
          query.sort === current.sort &&
          query.sortDirection === current.sortDirection))
    );
  }

  function usageRosterResult(): SessionsUsageResult | null {
    return usageSnapshot && isCurrentQuery(usageSnapshot.query, "roster")
      ? usageSnapshot.result
      : null;
  }

  function usageResult(
    projection: "all" | "calendar" | "filterOptions" = "all",
  ): SessionsUsageResult | null {
    return usageSnapshot && isCurrentQuery(usageSnapshot.query, projection)
      ? usageSnapshot.result
      : null;
  }

  function usageCreatorOptions() {
    return usageSnapshot?.query.agentId === currentQuery().agentId
      ? (usageSnapshot?.result?.creatorOptions ?? [])
      : [];
  }

  function applyUsageError(error: unknown) {
    const missingScope = isMissingOperatorReadScopeError(error);
    usageError = missingScope
      ? formatMissingOperatorReadScopeMessage("usage")
      : formatUiError(error, "request failed");
    if (missingScope) {
      usageSnapshot = null;
      creatorModels.select(undefined);
    }
  }

  function usageLoading(): boolean {
    return !routeDataInitialized || timers.dateDebounceTimer !== null || usageRequest.pending;
  }

  function manualRefreshPending(): boolean {
    return manualRefreshQuery !== null && isCurrentQuery(manualRefreshQuery);
  }

  async function refreshUsageManually(): Promise<void> {
    if (manualRefreshPending()) {
      return;
    }
    const query = currentQuery();
    manualRefreshQuery = query;
    for (const receipt of usagePublication().failures) {
      acknowledgedUsageFailures.add(receipt);
    }
    try {
      await refreshPolicy.request("manual");
    } finally {
      if (manualRefreshQuery === query) {
        manualRefreshQuery = null;
        notify();
      }
    }
  }

  const canReadUsage = () => hasOperatorReadAccess(gateway.snapshot?.hello?.auth ?? null);

  function loadUsage({
    refreshSessionKey,
    querySubmission = false,
    refresh,
  }: {
    refreshSessionKey?: string;
    querySubmission?: boolean;
    refresh?: "manual" | "automatic";
  } = {}): Promise<void> {
    const client = gateway.client;
    if (!client || !gateway.connected || !canReadUsage()) {
      refreshPolicy.markLoadDeferred();
      return Promise.resolve();
    }
    const query = currentQuery();
    pendingRefresh =
      Boolean(refresh) ||
      (pendingRefresh &&
        latestUsageRead !== null &&
        isCurrentQuery(latestUsageRead.query, "ranking", query));
    const pending = usageRequest.pending ? usageRequest.read : null;
    if (
      pending &&
      refresh !== "manual" &&
      latestUsageRead &&
      isCurrentQuery(latestUsageRead.query, "all", query)
    ) {
      return pending.then(() => undefined);
    }
    if (
      !refresh &&
      usageSnapshot?.result &&
      isCurrentQuery(usageSnapshot.query, "all", query) &&
      !usageCacheIncomplete()
    ) {
      usageRequest.reset();
      return Promise.resolve();
    }
    routeDataEnabled = false;
    usageError = null;
    latestUsageRead = { query, querySubmission };
    return usageRequest.run({ client, query, refreshSessionKey });
  }

  function setFilters(next: Partial<typeof filters>) {
    filters = { ...filters, ...next };
    notify();
  }

  function clearSelectionsAndDetails() {
    usageExportRequest.reset();
    setFilters({ selectedDays: [] });
    usageSelectedSessions = [];
    selectedSession = null;
    usageOffset = 0;
    details.clear();
  }

  function clearDebounce(timer: "dateDebounceTimer" | "queryDebounceTimer") {
    window.clearTimeout(timers[timer] ?? undefined);
    timers[timer] = null;
    if (timer === "dateDebounceTimer") {
      dateRead?.resolve(null);
      dateRead = null;
    }
  }

  function changeDates(dates: Partial<Pick<UsageFilterState, "startDate" | "endDate">>) {
    usageError = null;
    setFilters(dates);
    clearSelectionsAndDetails();
    clearDebounce("dateDebounceTimer");
    routeDataEnabled = false;
    if (dates.startDate !== undefined && dates.endDate !== undefined) {
      void loadUsage();
      return;
    }
    usageRequest.reset();
    dateRead = Promise.withResolvers<PageReadResult>();
    timers.dateDebounceTimer = window.setTimeout(() => {
      clearDebounce("dateDebounceTimer");
      void loadUsage();
    }, 400);
  }

  function handleGatewaySnapshot(change: GatewayPageChange) {
    if (!gateway.connected || !gateway.client) {
      return;
    }
    if (!canReadUsage()) {
      resetForClientChange();
      return;
    }
    void context.agents.ensureList();
    const publication = usagePublication();
    const usageCommitted = publication.committedAt > usageUpdatedAt;
    usageUpdatedAt = publication.updatedAt;
    if (change.identityChanged || change.becameConnected) {
      connectionEpoch = {};
      if (routeDataInitialized) {
        void refreshPolicy.request("reconnect").then(() => providerUsage.resume());
      }
    } else if (usageCommitted && routeDataInitialized) {
      void refreshPolicy.request("publication");
    }
    const sessionKey = usageSelectedSessions.length === 1 ? usageSelectedSessions[0] : undefined;
    if (change.becameAvailable && sessionKey) {
      for (const detail of [details.timeSeries, details.sessionLogs, details.session]) {
        void detail.recover(sessionKey, detail === details.session);
      }
    }
  }

  function selectSession(key: string, shiftKey: boolean, orderedKeys: string[]) {
    const selectedRow =
      usageRosterResult()?.sessions.find((session) => session.key === key) ??
      usageResult()?.overview?.selectedRows.find((session) => session.key === key);
    details.clear();
    usageSelectedSessions = toggleUsageRangeSelection(
      usageSelectedSessions,
      key,
      orderedKeys,
      shiftKey,
      "replace",
    );

    selectedSession = usageSelectedSessions.length === 1 ? (selectedRow ?? selectedSession) : null;
    void loadUsage();
    if (usageSelectedSessions.length === 1) {
      const sessionKey = usageSelectedSessions[0];
      if (sessionKey) {
        details.load(sessionKey);
      }
    }
  }

  function refreshOverview() {
    usageOffset = 0;
    void loadUsage();
  }

  function changeSelectedDays(selectedDays: string[]) {
    details.timeSeries.clear();
    setFilters({ selectedDays });
    const [key] = usageSelectedSessions;
    if (key && usageSelectedSessions.length === 1) {
      void details.timeSeries.load(key);
    }
    refreshOverview();
  }

  function isDraftQueryPending(): boolean {
    return (
      usageRequest.pending &&
      latestUsageRead !== null &&
      isCurrentQuery(latestUsageRead.query, "all", {
        ...currentQuery(),
        query: filters.queryDraft,
        offset: 0,
      })
    );
  }

  function applyQuery() {
    clearDebounce("queryDebounceTimer");
    if (isDraftQueryPending()) {
      return;
    }
    setFilters({ query: filters.queryDraft });
    usageOffset = 0;
    void loadUsage({
      querySubmission: true,
      refresh: usageError === null ? undefined : "automatic",
    });
  }

  function read() {
    const breakdown = creatorBreakdown.read();
    const availability = breakdownAvailability();
    const timeSeries = details.timeSeries.data;
    const conversation = resolveUsageConversationTarget(context, selectedSession);
    return {
      result: usageResult(),
      data: {
        loading: usageLoading(),
        manualRefreshPending: manualRefreshPending(),
        querySubmitting:
          (filters.queryDraft.trim() !== "" || latestUsageRead?.querySubmission === true) &&
          isDraftQueryPending(),
        read: !routeDataInitialized ? routeRead.promise : (dateRead?.promise ?? usageRequest.read),
        exporting: usageExportRequest.pending,
        error: usageError,
        partialNotice: usageResult()?.partial?.message ?? null,
        sessions: usageRosterResult()?.sessions ?? [],
        sessionPage: usageRosterResult()?.overview,
        creatorOptions: usageCreatorOptions(),
        creatorModelScope: creatorModels.read(),
        creatorBreakdown: breakdown,
        retainedCreators: availability === "incomplete" ? usageSnapshot?.creatorRanking : undefined,
        filterOptions:
          usageSnapshot && isCurrentQuery(usageSnapshot.query, "filterOptions")
            ? usageSnapshot.result?.overview?.filterOptions
            : undefined,
        overview: usageResult()?.overview,
        selectedSession: details.session.data ?? selectedSession,
        totals: usageResult()?.totals ?? null,
        aggregates: usageResult()?.aggregates ?? null,
        costDaily: usageResult("calendar")?.aggregates.costDaily ?? [],
        readChartSnapshot: (projection: "calendar" | "filterOptions") => usageResult(projection),
        cacheRefresh: usageCacheIncomplete()
          ? usageRefreshFailed()
            ? ("failed" as const)
            : ("retrying" as const)
          : ("complete" as const),
        providerUsage: providerUsage.summary?.providers ?? [],
        providerUsageStalled: providerUsage.incomplete && refreshPolicy.incompleteUsageExhausted,
        providerUsageUnavailable: providerUsage.unavailable,
      },
      filters: { ...filters, selectedSessions: usageSelectedSessions },
      display,
      detail: {
        conversationHref: conversation?.href ?? null,
        context: {
          weight: details.session.data?.contextWeight,
          read: details.session.read,
          status: details.session.status,
        },
        timeSeries,
        timeSeriesRead: details.timeSeries.read,
        timeSeriesStatus: details.timeSeries.status,
        sessionLogs: details.sessionLogs.data,
        sessionLogsRead: details.sessionLogs.read,
        sessionLogsStatus: details.sessionLogs.status,
      },
      callbacks: {
        filters: {
          onDatesChange: changeDates,
          onScopeChange: (
            scope: Partial<Pick<UsageFilterState, "scope" | "creatorKey" | "timeZone">>,
          ) => {
            const next = { ...filters, ...scope };
            if (
              next.scope === filters.scope &&
              next.creatorKey === filters.creatorKey &&
              next.timeZone === filters.timeZone
            ) {
              return;
            }
            setFilters(scope);
            clearSelectionsAndDetails();
            void loadUsage();
          },
          onRefresh: refreshUsageManually,
          onToggleHeaderPinned: () => {
            setPresentation((draft) => {
              draft.display.headerPinned = !draft.display.headerPinned;
            });
          },
          onQueryDraftChange: (query: string) => {
            setFilters({ queryDraft: query });
            clearDebounce("queryDebounceTimer");
            timers.queryDebounceTimer = window.setTimeout(() => {
              timers.queryDebounceTimer = null;
              applyQuery();
            }, 250);
          },
          onApplyQuery: applyQuery,
          onClearQuery: () => {
            clearDebounce("queryDebounceTimer");
            setFilters({ queryDraft: "", query: "" });
            refreshOverview();
          },
          onSelectDay: (day: string, shiftKey: boolean, orderedDays: string[]) => {
            changeSelectedDays(
              toggleUsageRangeSelection(filters.selectedDays, day, orderedDays, shiftKey, "toggle"),
            );
          },
          onClearDays: () => changeSelectedDays([]),
          onClearSessions: () => {
            usageSelectedSessions = [];
            selectedSession = null;
            details.clear();
            void loadUsage();
          },
          onClearFilters: () => {
            clearSelectionsAndDetails();
            refreshOverview();
          },
        },
        display: {
          onCreatorModelChange: (model: CreatorModel | undefined) => creatorModels.select(model),
          onToggleCreatorBreakdown:
            breakdown?.status === "suspended"
              ? creatorBreakdown.dismiss
              : availability === "ready"
                ? creatorBreakdown.toggle
                : undefined,
          onExportJson: () => void usageExportRequest.run("json"),
          onExportCsv: (format: "sessions-csv" | "daily-csv") =>
            void usageExportRequest.run(format),
          onPageChange: (offset: number) => {
            usageOffset = offset;
            void loadUsage();
          },
          onChange: (next: Partial<UsageDisplayState>) => {
            const { sessionSort, sessionSortDir, ...local } = next;
            display = {
              sessionSort: sessionSort ?? display.sessionSort,
              sessionSortDir: sessionSortDir ?? display.sessionSortDir,
            };
            setPresentation((draft) => {
              Object.assign(draft.display, local);
            });
            if (next.sessionSort !== undefined || next.sessionSortDir !== undefined) {
              refreshOverview();
            }
            notify();
          },
        },
        details: {
          onOpenConversation: () => {
            if (conversation) {
              context.navigate("chat", conversation.options);
            }
          },
          onToggleContextExpanded: () => {
            setPresentation((draft) => {
              draft.display.contextExpanded = !draft.display.contextExpanded;
            });
          },
          onSelectSession: selectSession,
          onTimeSeriesModeChange: (mode: UsageDetailPresentation["timeSeriesMode"]) => {
            setPresentation((draft) => {
              draft.detail.timeSeriesMode = mode;
            });
          },
          onTimeSeriesBreakdownChange: (
            mode: UsageDetailPresentation["timeSeriesBreakdownMode"],
          ) => {
            setPresentation((draft) => {
              draft.detail.timeSeriesBreakdownMode = mode;
            });
          },
          onTimeSeriesCursorRangeChange: (start: number | null, end: number | null) => {
            if (details.timeSeries.data === timeSeries) {
              setPresentation((draft) => {
                draft.detail.timeSeriesCursorStart = start;
                draft.detail.timeSeriesCursorEnd = end;
              });
            }
          },
        },
      },
    };
  }
  const projection = projectMutableSource(context, read);
  publish = projection.publish;
  gateway.connect();
  const stopAgentScope = observeAgentScope(context.agentSelection);
  onCleanup(() => {
    publish = () => {};
    routeRead.resolve(null);
    stopAgentScope();
    clearDebounce("dateDebounceTimer");
    clearDebounce("queryDebounceTimer");
    refreshPolicy.dispose();
    creatorBreakdown.dispose();
    creatorModels.dispose();
    usageRequest.reset();
    providerUsage.cancel();
    details.cancel();
    usageExportRequest.reset();
    gateway.dispose();
  });

  return {
    read() {
      const state = projection.read();
      return {
        ...state,
        display: { ...state.display, ...presentation.display },
        detail: { ...state.detail, ...presentation.detail },
      };
    },
    setRouteData,
    result: () => projection.read().result,
  };
}
