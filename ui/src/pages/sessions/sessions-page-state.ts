import { createMemo, onSettled } from "solid-js";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { selectApplicationSession } from "../../app/agent-selection.ts";
import type { ApplicationContext, ApplicationNavigationOptions } from "../../app/context.ts";
import {
  captureSessionMutationScope,
  isSessionMutationScopeCurrent,
} from "../../components/session-mutation-scope.ts";
import { t } from "../../i18n/index.ts";
import { registerSessionOrganizationEnglish } from "../../i18n/locales/en-session-organization.ts";
import { watchAgentScope } from "../../lib/agents/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { observeState } from "../../lib/reactive/observe-state.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import { sessionAccessRowForBatch } from "../../lib/session-method-access.ts";
import type { SessionArchivedFilter, SessionListSnapshot } from "../../lib/sessions/index.ts";
import { filterSessionRows } from "../../lib/sessions/navigation.ts";
import {
  resolveSessionPreferredFaceForKey,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import { SESSIONS_PAGE_DEFAULT_LIMIT } from "../../lib/sessions/session-requests.ts";
import { normalizeSessionsGroupBy } from "../../lib/sessions/table-grouping.ts";
import { getSafeLocalStorage } from "../../local-storage.ts";
import {
  sessionAgentId,
  sessionAgentIds,
  sessionAgentIdentityById,
  sessionPathAgentId,
  sessionTableNavigation,
} from "./agent-scope.ts";
import { createSessionsArchive } from "./archive-actions.ts";
import { createSessionGroups } from "./custom-groups.ts";
import { resolveSessionDeleteOutcome } from "./delete-outcome.ts";
import { buildSessionsListQuery, sessionRouteOptions } from "./list-query.ts";
import type { SessionsPageMutationResult } from "./mutation-runner.ts";
import { createSessionsDialog } from "./page-dialog.ts";
import type { SessionsPageRequestScope } from "./request-scope.ts";
import { createSessionsRosterReadiness } from "./roster-readiness.ts";
import type { SessionsRouteData } from "./route.ts";
import {
  reconcileSelectedSessions,
  settleSelectedSession,
  updateSelectedSessions,
  type SessionDeleteRow,
} from "./selection.ts";
import { loadSessionDevices } from "./session-devices.ts";
import type { SessionsAdvancedFiltersProps } from "./sessions-filters.tsx";
import { createSessionsPageMenu } from "./sessions-page-menu.ts";
import { createSessionsPageMutations } from "./sessions-page-mutations.ts";
import type { SessionsPageListBinding, SessionsPageState } from "./sessions-page-state.types.ts";
import { createTranscriptSearch } from "./transcript-search.ts";

registerSessionOrganizationEnglish();

const SESSION_SEARCH_DEBOUNCE_MS = 200;
const GROUP_BY_STORAGE_KEY = "openclaw:sessions:group-by";
const SESSION_LIST_STEP = 50;

function storedGroupBy() {
  const stored = getSafeLocalStorage()?.getItem(GROUP_BY_STORAGE_KEY);
  return stored ? normalizeSessionsGroupBy(stored) : ("date" as const);
}

export type SessionsPageOwner = ReturnType<typeof createSessionsPage>;

export function createSessionsPage(
  application: ApplicationContext,
  initialRouteData?: SessionsRouteData,
) {
  let routeData = initialRouteData ?? sessionRouteOptions(application.router.getState().location);
  let active = true;
  function setRouteData(next?: SessionsRouteData) {
    if (!next || routeData === next) {
      return;
    }
    routeData = next;
    applyRouteData();
    synchronize();
    publish();
  }

  const observation = observeState<SessionsPageState>({
    sortColumn: "updated",
    sortDir: "desc",
    groupBy: storedGroupBy(),
    visibleRows: SESSION_LIST_STEP,
    result: null,
    roster: null,
    loading: false,
    refreshing: false,
    preparingArchivedDelete: false,
    error: null,
    activeMinutes: "",
    limit: String(SESSIONS_PAGE_DEFAULT_LIMIT),
    includeGlobal: true,
    includeUnknown: false,
    statusFilter: "active",
    searchQuery: "",
    deviceFilter: null,
    deviceOptions: [],
    groupFilter: null,
    ownerFilter: null,
    ownerOptions: [],
    transcriptSearchQuery: "",
    selectedSessions: new Map<string, SessionDeleteRow>(),
    sessionMenu: null,
    sessionMenuWork: null,
    transcriptSearch: null,
  });
  const state = observation.state;
  const publish = observation.invalidate;
  const transcriptSearch = createTranscriptSearch({
    state,
    captureScope: captureRequestScope,
    isCurrent: isRequestScopeCurrent,
    listOptions: (scope) => ({ ...sessionListOptions(scope.context, ""), excludeSubagents: true }),
  });
  let deepLinkSessionKey: string | null = null;

  let pageEpoch = 0;
  let selectionEpoch = 0;
  const queuedRestores = new Map<string, string>();
  let deviceRequest = 0;
  let pluginActionLifetime = new AbortController();
  let commandRetirement = Promise.withResolvers<void>();
  let listBinding: SessionsPageListBinding | undefined;
  let unsubscribeList: (() => void) | undefined;
  let listRequest: Promise<void> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let appliedListResult: SessionsListResult | null | undefined;
  let appliedArchiving = "";
  const rosterReadiness = createSessionsRosterReadiness(state);
  const inputDialog = createSessionsDialog((message) => {
    state.error = message;
  });
  const mutations = createSessionsPageMutations({
    application,
    state,
    captureScope: captureRequestScope,
    isCurrent: isRequestScopeCurrent,
    refresh: refreshSessionList,
    listOptions: sessionListOptions,
    reconcile: reconcileList,
    onDeleted: (scope, requests, deleted) => {
      const outcome = resolveSessionDeleteOutcome(scope.context, requests, deleted, {
        selectedSessions: state.selectedSessions,
        deepLinkSessionKey,
      });
      state.selectedSessions = outcome.selectedSessions;
      deepLinkSessionKey = outcome.deepLinkSessionKey;
      if (outcome.selection) {
        selectApplicationSession({
          selection: scope.context.agentSelection,
          gateway: scope.gateway,
          ...outcome.selection,
        });
      }
    },
  });
  const {
    patchSession,
    publishError: publishRequestError,
    accessError: mutationAccessError,
    disabledReason: mutationDisabledReason,
    selectedDeleteDisabledReason,
  } = mutations;
  const observeAgentScope = watchAgentScope(() => {
    retirePageOperations();
    transcriptSearch.reset();
    if (!deepLinkSessionKey) {
      resetSelection();
      clearSearchTimer();
      bindSessionList();
    }
    synchronize();
    publish();
  });

  const gatewayLifecycle = new GatewayPageBinding(
    () => {
      if (active) {
        synchronize();
        publish();
      }
    },
    {
      getGateway: () => application.gateway,
      onIdentityChange: ({ presentationChanged }) => {
        appliedListResult = listBinding?.sessions.listSnapshot(listBinding.query).result;
        state.result = null;
        state.deviceOptions = [];
        state.error = null;
        resetSelection();
        if (presentationChanged) {
          transcriptSearch.reset("");
          deepLinkSessionKey = null;
        }
      },
      invalidateRequests: () => {
        if (active) {
          invalidatePageWork();
        }
      },
    },
  );

  function resetSelection() {
    selectionEpoch += 1;
    queuedRestores.clear();
    state.selectedSessions = new Map();
  }

  function synchronize() {
    bindSessionList();
  }

  function retirePageOperations() {
    pluginActionLifetime.abort();
    pluginActionLifetime = new AbortController();
    pageEpoch += 1;
    mutations.retire();
    commandRetirement.resolve();
    commandRetirement = Promise.withResolvers<void>();
    menu.close();
  }

  function invalidatePageWork() {
    retirePageOperations();
    clearSearchTimer();
    listRequest = undefined;
    rosterReadiness.retire();
    transcriptSearch.reset();
    state.loading = false;
    state.refreshing = false;
  }

  const archiveActions = createSessionsArchive({
    captureScope: captureRequestScope,
    clearError: () => {
      state.error = null;
    },
    isCurrent: isRequestScopeCurrent,
    publishError: publishRequestError,
    refresh: refreshSessionList,
    agentId: sessionAgentId,
  });

  let restoringSelection: number | undefined;

  function selectedRestoreRows() {
    const rows = (state.result?.sessions ?? []).filter(
      (row) =>
        state.selectedSessions.has(row.key) &&
        state.selectedSessions.get(row.key)?.sessionId === row.sessionId &&
        row.archived === true,
    );
    return {
      saved: rows.filter((row) => row.sessionId?.trim()),
      unsaved: rows.filter((row) => !row.sessionId?.trim()),
    };
  }

  function restoresAreQueued() {
    const snapshot = application.gateway.snapshot;
    return (
      snapshot.phase !== "connected" ||
      Boolean(snapshot.deferredIntentCount || snapshot.deferredIntentDraining)
    );
  }

  function restoreDisabledReason(): string | undefined {
    if (state.statusFilter !== "archived" || state.selectedSessions.size === 0) {
      return undefined;
    }
    const { saved, unsaved } = selectedRestoreRows();
    const session = sessionAccessRowForBatch(saved.length > 0 ? saved : unsaved);
    if (!session) {
      return t("connection.queued", { count: String(state.selectedSessions.size) });
    }
    const patch = { archived: false };
    return mutationDisabledReason({
      ...(restoresAreQueued()
        ? { method: "sessions.patch", params: patch, allowDeferred: true }
        : { method: "sessions.patchMany", params: { patch } }),
      sessionScope: true,
      session,
    });
  }

  const ownsSelection = (selection: number) => active && selectionEpoch === selection;

  async function queueRestore(
    { key, sessionId = "" }: GatewaySessionRow,
    scope: SessionsPageRequestScope,
    selection: number,
  ) {
    queuedRestores.set(key, sessionId);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    void patchSession(key, { archived: false }, scope, sessionId, {
      sessionScope: true,
      onSettled: resolve,
    });
    const restored = await promise;
    if (!ownsSelection(selection)) {
      return;
    }
    queuedRestores.delete(key);
    if (restored) {
      state.selectedSessions = settleSelectedSession(state.selectedSessions, key, sessionId);
    } else {
      reconcileList();
    }
  }

  async function restoreSelected(): Promise<SessionsPageMutationResult | void> {
    const selection = selectionEpoch;
    if (restoringSelection === selection) {
      return;
    }
    const { saved, unsaved } = selectedRestoreRows();
    const scope = captureRequestScope({ allowDeferred: true });
    restoringSelection = selection;
    let queued: Promise<void>[] = [];
    try {
      let restored: Awaited<ReturnType<typeof archiveActions.restoreMany>> = [];
      if (scope && restoresAreQueued()) {
        queued = saved.map((row) => queueRestore(row, scope, selection));
      } else {
        restored = await archiveActions.restoreMany(saved);
      }
      if (!scope || !isRequestScopeCurrent(scope)) {
        return "stale";
      }
      if (unsaved.length > 0) {
        const names = unsaved.map((row) => resolveSessionDisplayName(row.key, row)).join(", ");
        const skipped = `${names}: ${t("sessionsView.lifecycleIdentityRequired")}`;
        state.error =
          saved.length > 0 && state.error != null
            ? `${formatUiError(state.error)}; ${skipped}`
            : skipped;
      }
      if (selectionEpoch !== selection) {
        return "stale";
      }
      let selected = state.selectedSessions;
      for (const row of restored) {
        selected = settleSelectedSession(selected, row.key, row.sessionId ?? "");
      }
      state.selectedSessions = selected;
    } finally {
      if (restoringSelection === selection) {
        restoringSelection = undefined;
      }
    }
    await Promise.all(queued);
    if (!ownsSelection(selection)) {
      return "stale";
    }
    return state.selectedSessions.size === 0 && unsaved.length === 0 ? "completed" : undefined;
  }

  const categoryCatalog = projectOwner(
    application.sessions,
    (source) => source.state.groups,
    Object.is,
  );
  const groups = createSessionGroups({
    state,
    customGroups: categoryCatalog.read,
    captureScope: captureRequestScope,
    isCurrent: isRequestScopeCurrent,
    accessError: (scope) =>
      mutationAccessError(scope, {
        method: "sessions.groups.create",
        requiredScope: "operator.write",
      }),
    patch: patchSession,
    dialog: inputDialog,
  });

  const menu = createSessionsPageMenu({
    context: application,
    state,
    captureScope: captureRequestScope,
    isCurrent: isRequestScopeCurrent,
    isActive: () => active,
    groups,
    mutations,
    archive: archiveActions.archive,
    rename: renameSession,
    refresh: refreshSessionList,
    publishError: publishRequestError,
  });

  function captureRequestScope(
    options: Pick<SessionsPageRequestScope, "allowDeferred"> = {},
  ): SessionsPageRequestScope | null {
    if (!active) {
      return null;
    }
    const gateway = application.gateway;
    const client = gatewayLifecycle.gateway === gateway ? gatewayLifecycle.client : null;
    if (!client || gateway.snapshot.client !== client) {
      return null;
    }
    if (options.allowDeferred) {
      return captureSessionMutationScope(application, {
        epoch: pageEpoch,
        signal: pluginActionLifetime.signal,
        allowDeferred: true,
        selectedAgentId: application.agentSelection.state.selectedId ?? "",
      });
    }
    if (!gatewayLifecycle.connected) {
      return null;
    }
    return {
      epoch: pageEpoch,
      signal: pluginActionLifetime.signal,
      context: application,
      gateway,
      sessions: application.sessions,
      client,
    };
  }

  function isRequestScopeCurrent(scope: SessionsPageRequestScope): boolean {
    return active && isSessionMutationScopeCurrent(application, scope, pageEpoch);
  }

  function applyRouteData() {
    const data = routeData;
    state.statusFilter = data.statusFilter;
    state.deviceFilter = data.deviceFilter ?? null;
    if (data.linkedSessionKey || deepLinkSessionKey) {
      state.activeMinutes = "";
      state.limit = String(SESSIONS_PAGE_DEFAULT_LIMIT);
      state.includeGlobal = true;
      state.includeUnknown = Boolean(data.linkedSessionKey);
    }
    if (data.linkedSessionKey) {
      state.searchQuery = "";
      resetSelection();
    }
    deepLinkSessionKey = data.linkedSessionKey;
  }

  function sessionListOptions(context: ApplicationContext, search = state.searchQuery) {
    return buildSessionsListQuery(
      context.agentSelection.state.scopeId,
      state,
      deepLinkSessionKey,
      search,
    );
  }

  function bindSessionList(refreshMissing = true): SessionsPageListBinding | undefined {
    if (!active) {
      return undefined;
    }
    const sessions = application.sessions;
    const query = sessionListOptions(application);
    const key = JSON.stringify(query);
    const current = listBinding;
    const transcriptKey = JSON.stringify(sessionListOptions(application, ""));
    if (current?.sessions !== sessions || current.key !== key) {
      if (current?.sessions === sessions && sessions.listSnapshot(current.query).loading) {
        void loadSessionList(current);
      }
      unsubscribeList?.();
      unsubscribeList = undefined;
      if (current?.sessions !== sessions || current.transcriptKey !== transcriptKey) {
        transcriptSearch.reset();
      }
      state.result = null;
      state.error = null;
      resetSelection();
      state.visibleRows = SESSION_LIST_STEP;
      listBinding = { sessions, query, key, transcriptKey };
      appliedListResult = undefined;
      rosterReadiness.restart(captureRequestScope() !== null);
    }
    const binding = listBinding!;
    if (unsubscribeList) {
      return binding;
    }
    state.loading = application.gateway.snapshot.phase === "connected";
    if (!captureRequestScope() || searchTimer !== undefined || listRequest) {
      return binding;
    }
    const apply = (snapshot: SessionListSnapshot) => {
      applyListSnapshot(binding, snapshot);
    };
    const stopList = sessions.subscribeList(query, apply);
    const stopArchiveVisibility = sessions.subscribe(() => apply(sessions.listSnapshot(query)));
    unsubscribeList = () => {
      stopList();
      stopArchiveVisibility();
    };
    const snapshot = sessions.listSnapshot(query);
    apply(snapshot);
    if (refreshMissing && (!snapshot.result || snapshot.loading)) {
      void loadSessionList(binding);
    }
    return binding;
  }

  function applyListSnapshot(binding: SessionsPageListBinding, snapshot: SessionListSnapshot) {
    if (listBinding !== binding || application.sessions !== binding.sessions) {
      return;
    }
    rosterReadiness.update(snapshot.loading, snapshot.error);
    const result = snapshot.result;
    if (!result) {
      return;
    }
    const isLifecyclePending = (row: Pick<GatewaySessionRow, "key" | "sessionId">) =>
      binding.sessions.archiveVisibility(row.key) === "pending" ||
      (state.statusFilter === "archived" && mutations.isRestoring(row));
    const archiving = String(result.sessions.filter(isLifecyclePending).map(({ key }) => key));
    if (result !== appliedListResult || archiving !== appliedArchiving) {
      appliedListResult = result;
      appliedArchiving = archiving;
      state.result = filterSessionRows(result, {
        archivedFilter: state.statusFilter,
        isHidden: isLifecyclePending,
      });
      if (!state.ownerFilter && result.owners) {
        state.ownerOptions = result.owners;
      }
      void application.agentIdentity.ensure(sessionAgentIds(state.result.sessions));
    }
    if (!snapshot.loading && !snapshot.error && state.result && state.selectedSessions.size > 0) {
      state.selectedSessions = reconcileSelectedSessions(
        state.selectedSessions,
        state.result.sessions,
        (row) =>
          binding.sessions.deletionState(
            row.key,
            sessionAgentId(row.key, application),
            row.sessionId,
          ) === "pending" ||
          isLifecyclePending(row) ||
          (queuedRestores.has(row.key) && queuedRestores.get(row.key) === row.sessionId),
      );
    }
  }

  function reconcileList() {
    const binding = listBinding;
    if (binding) {
      applyListSnapshot(binding, binding.sessions.listSnapshot(binding.query));
    }
  }

  async function refreshSessionList(scope = captureRequestScope()) {
    if (!scope) {
      return;
    }
    clearSearchTimer();
    const binding = bindSessionList(false);
    if (!binding || binding.sessions !== scope.sessions || !isRequestScopeCurrent(scope)) {
      return;
    }
    state.error = null;
    await loadSessionList(binding, { force: true });
    if (isRequestScopeCurrent(scope) && listBinding === binding) {
      applyListSnapshot(binding, binding.sessions.listSnapshot(binding.query));
    }
  }

  function loadSessionList(
    binding: SessionsPageListBinding,
    options: { force?: boolean; offset?: number; append?: boolean } = {},
  ): Promise<void> {
    if (listRequest) {
      if (options.force && unsubscribeList) {
        void binding.sessions.refreshList({ ...binding.query, ...options });
      }
      return listRequest;
    }
    if (!captureRequestScope()) {
      return Promise.resolve();
    }
    const completion = createDeferredCore();
    const pending = completion.promise.finally(() => {
      if (listRequest !== pending) {
        return;
      }
      listRequest = undefined;
      state.refreshing = false;
      bindSessionList();
    });
    listRequest = pending;
    state.refreshing = true;
    completion.resolve(binding.sessions.refreshList({ ...binding.query, ...options }));
    return pending;
  }

  function clearSearchTimer() {
    clearTimeout(searchTimer);
    searchTimer = undefined;
  }

  function navigateFilters() {
    const search = new URLSearchParams();
    if (state.statusFilter !== "active") {
      search.set("status", state.statusFilter);
    }
    if (state.deviceFilter) {
      search.set("device", state.deviceFilter);
    }
    application.navigate("sessions", search.size ? { search: `?${search}` } : undefined);
  }

  async function loadDevices() {
    const scope = captureRequestScope();
    if (!scope) {
      return;
    }
    const request = ++deviceRequest;
    const options = await loadSessionDevices(scope);
    if (request === deviceRequest && isRequestScopeCurrent(scope)) {
      state.deviceOptions = options;
    }
  }

  function updateFilters(next: Parameters<SessionsAdvancedFiltersProps["onFiltersChange"]>[0]) {
    state.activeMinutes = next.activeMinutes;
    state.limit = next.limit;
    state.includeGlobal = next.includeGlobal;
    state.includeUnknown = next.includeUnknown;
    const deviceChanged = state.deviceFilter !== next.deviceFilter;
    state.deviceFilter = next.deviceFilter;
    state.groupFilter = next.groupFilter;
    state.ownerFilter = next.ownerFilter;
    resetSelection();
    deepLinkSessionKey = null;
    if (deviceChanged) {
      navigateFilters();
    }
    void refreshSessionList();
  }

  function updateStatusFilter(statusFilter: SessionArchivedFilter) {
    if (statusFilter === state.statusFilter) {
      return;
    }
    state.statusFilter = statusFilter;
    clearSearchTimer();
    resetSelection();
    deepLinkSessionKey = null;
    state.loading = true;
    state.error = null;
    navigateFilters();
    synchronize();
  }

  function updateSelection(keys: string[], mode: "select" | "toggle" | "deselect") {
    state.selectedSessions = updateSelectedSessions(
      state.selectedSessions,
      state.result?.sessions ?? [],
      keys,
      mode,
    );
  }

  async function renameSession(row: GatewaySessionRow) {
    await inputDialog.rename(
      row,
      captureRequestScope({ allowDeferred: true }),
      isRequestScopeCurrent,
      (scope, patch) => patchSession(row.key, patch, scope, row.sessionId, { sessionScope: true }),
    );
  }

  function viewProps() {
    const { selectedSessions, sessionMenuWork: _sessionMenuWork, ...viewState } = state;
    const personGroupingAvailable = (state.result?.owners?.length ?? 0) > 1;
    return {
      ...viewState,
      commandEpoch: pageEpoch,
      viewerProfileId: application.gateway.snapshot.selfUser?.id ?? null,
      refreshDisabled: application.gateway.snapshot.phase !== "connected",
      basePath: application.basePath,
      ...sessionTableNavigation(application),
      transcriptSearchAvailable: application.gateway.snapshot.phase === "connected",
      agentIdentityById: agentIdentityById(),
      personGroupingAvailable,
      groupBy:
        personGroupingAvailable || state.groupBy !== "person" ? state.groupBy : ("none" as const),
      categoryCatalog: categoryCatalog.read(),
      selectedKeys: new Set(selectedSessions.keys()),
      groupWriteDisabledReason: mutationDisabledReason({
        method: "sessions.patch",
        requiredScope: "operator.write",
      }),
      groupCreateDisabledReason: mutationDisabledReason({
        method: "sessions.groups.create",
        requiredScope: "operator.write",
      }),
      archiveDisabledReason: mutationDisabledReason({
        method: "sessions.patch",
        params: { key: "", archived: true },
        sessionScope: true,
      }),
      restoreDisabledReason: restoreDisabledReason(),
      deleteArchivedDisabledReason: mutationDisabledReason({
        method: "sessions.delete",
        params: { key: "", archivedOnly: true, deleteTranscript: true },
      }),
      deleteSelectedDisabledReason: selectedDeleteDisabledReason(),
      onFiltersOpen: () => void loadDevices(),
      onFiltersChange: (next: Parameters<typeof updateFilters>[0]) => updateFilters(next),
      onClearFilters: () => {
        state.searchQuery = "";
        updateFilters({
          activeMinutes: "",
          limit: String(SESSIONS_PAGE_DEFAULT_LIMIT),
          includeGlobal: true,
          includeUnknown: false,
          deviceFilter: null,
          groupFilter: null,
          ownerFilter: null,
        });
      },
      onSearchChange: (query: string) => {
        deepLinkSessionKey = null;
        state.searchQuery = query;
        resetSelection();
        clearSearchTimer();
        if (captureRequestScope()) {
          searchTimer = setTimeout(() => {
            searchTimer = undefined;
            bindSessionList();
          }, SESSION_SEARCH_DEBOUNCE_MS);
        }
        bindSessionList();
      },
      onTranscriptSearchChange: actions.updateTranscriptSearchQuery,
      onTranscriptSearch: (): void => void actions.runTranscriptSearch(),
      onClearTranscriptSearch: () => transcriptSearch.reset(""),
      onSortChange: (
        column: SessionsPageState["sortColumn"],
        direction: SessionsPageState["sortDir"],
      ) => {
        state.sortColumn = column;
        state.sortDir = direction;
      },
      onGroupByChange: (mode: SessionsPageState["groupBy"]) => {
        state.groupBy = mode;
        try {
          getSafeLocalStorage()?.setItem(GROUP_BY_STORAGE_KEY, mode);
        } catch {}
      },
      onAssignCategory: groups.assign,
      onRequestNewCategory: (sessionKey?: string): void =>
        void actions.requestNewCategory(sessionKey),
      onShowMore: (loadedAll: boolean) => {
        state.visibleRows += SESSION_LIST_STEP;
        const binding = listBinding;
        const offset = state.result?.nextOffset;
        if (loadedAll && binding && state.result?.hasMore && offset != null && !state.loading) {
          void loadSessionList(binding, { offset, append: true });
        }
      },
      onRefresh: (): void => void refreshSessionList(),
      onStatusFilterChange: (statusFilter: SessionArchivedFilter) =>
        updateStatusFilter(statusFilter),
      onDeleteAllArchived: () => actions.deleteAllArchived(),
      onToggleSelect: (key: string) => updateSelection([key], "toggle"),
      onSelectPage: (keys: string[]) => updateSelection(keys, "select"),
      onDeselectPage: (keys: string[]) => updateSelection(keys, "deselect"),
      onDeselectAll: resetSelection,
      onDeleteSelected: () => actions.deleteSelected(),
      onArchive: (row: GatewaySessionRow) => actions.archive(row),
      onArchiveSelected: async () => {
        const rows = (state.result?.sessions ?? []).filter(
          (row) => state.selectedSessions.get(row.key)?.sessionId === row.sessionId,
        );
        const outcome = await archiveActions.archiveMany(rows);
        if (outcome !== "completed") {
          return outcome;
        }
        const remaining = new Map(state.selectedSessions);
        for (const row of rows) {
          if (remaining.get(row.key)?.sessionId === row.sessionId) {
            remaining.delete(row.key);
          }
        }
        state.selectedSessions = remaining;
        return remaining.size ? "stale" : "completed";
      },
      onRestoreSelected: restoreSelected,
      onNavigateToMessage: (options: ApplicationNavigationOptions) =>
        application.navigate("chat", options),
      onNavigateToChat: (sessionKey: string) => {
        const face = resolveSessionPreferredFaceForKey(application, sessionKey);
        const target = sessionNavigationTarget({
          context: application,
          face,
          sessionKey,
          agentId: sessionPathAgentId(sessionKey, application),
          preferenceDerivedFace: true,
        });
        application.navigate(face, target.options);
      },
      onOpenSessionMenu: actions.openSessionMenu,
    };
  }

  const actions = {
    deleteSelected: mutations.deleteSelected,
    deleteAllArchived: mutations.deleteAllArchived,
    deleteSessionFromMenu: mutations.deleteSessionFromMenu,
    stopCloudWorker: mutations.stopCloudWorker,
    rememberCustomGroup: groups.remember,
    requestNewCategory: groups.create,
    patchSession,
    forkSession: mutations.forkSession,
    runPluginAction: mutations.runPluginAction,
    updateTranscriptSearchQuery: transcriptSearch.update,
    runTranscriptSearch: transcriptSearch.run,
    openSessionMenu: menu.open,
    archive: archiveActions.archive,
  };

  const identities = projectOwner(application.agentIdentity, (source) => source);
  const identityRows = createMemo(() => observation.read().result?.sessions ?? []);
  const agentIdentityById = createMemo(() =>
    sessionAgentIdentityById(
      identityRows(),
      (agentId) => identities.read().get(agentId) ?? undefined,
    ),
  );
  const presentationSources = [application.navigation, application.plugins].map((owner) =>
    projectOwner(owner, (source) => source),
  );
  const revision = () =>
    presentationSources.reduce((sum, source) => sum + source.revision(), observation.revision());
  onSettled(() => {
    const stopScope = observeAgentScope(application.agentSelection);
    applyRouteData();
    gatewayLifecycle.connect();
    return () => {
      active = false;
      rosterReadiness.dispose();
      commandRetirement.resolve();
      observation.dispose();
      stopScope();
      unsubscribeList?.();
      pluginActionLifetime.abort();
      clearSearchTimer();
      inputDialog.abort();
      gatewayLifecycle.dispose();
    };
  });
  return {
    actions,
    observeCommandCompletion: <T>(completion: Promise<T>): Promise<T | void> =>
      Promise.race([completion, commandRetirement.promise]),
    setRouteData,
    revision,
    menu: () => {
      revision();
      return menu.props();
    },
    view: () => {
      revision();
      return viewProps();
    },
  };
}
