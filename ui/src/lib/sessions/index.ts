import type { SessionCatalogPullRequestSummary } from "../../../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import { CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT } from "../../../../src/gateway/control-ui-contract.js";
import { registerListener } from "../../../../src/shared/listeners.js";
import type { SessionsListResult } from "../../api/types.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { type SelectedAgentSource, watchSelectedAgent } from "../agents/watch-selected-agent.ts";
import { createGatewayConnectionLifecycle } from "../gateway-connection-lifecycle.ts";
import { isSessionRunStateActive } from "../session-run-state.ts";
import type { SessionCreateOutcome } from "./create.ts";
import { captureBootRoster } from "./session-boot-roster.ts";
import { createSessionBootSnapshot } from "./session-boot-snapshot.ts";
import {
  createSessionState,
  type SessionCacheOptions,
  type SessionCapability,
  type SessionGateway,
  type SessionState,
} from "./session-capability.ts";
import { createSessionDeletions } from "./session-deletions.ts";
import { createSessionEventSubscriptionOwner } from "./session-event-subscription.ts";
import { createSessionGitHubPublication } from "./session-github-publication.ts";
import { createSessionGroupCatalog } from "./session-group-catalog.ts";
import { normalizeAgentId, parseAgentSessionKey } from "./session-key.ts";
import { isPrimarySessionListQuery, isSessionListInvalidation } from "./session-list-query.ts";
import { createSessionMutations } from "./session-mutations.ts";
import { optimisticSessionRowFields } from "./session-pending-rows.ts";
import { createSessionPermissionProjection } from "./session-permission-projection.ts";
import { createSessionReconciliation } from "./session-reconciliation.ts";
import { sessionRetryDelayMs } from "./session-retry.ts";
import { createSessionRosterRefresh } from "./session-roster-refresh.ts";
import { sanitizeSessionRow } from "./session-row-reconcile.ts";
import type { SessionRunTerminal } from "./session-run-terminal.ts";
import { createSessionScopedOperations } from "./session-scoped-operations.ts";
import { createSessionThinkingClaims } from "./session-thinking-claims.ts";

export type { SessionArchivedFilter } from "./navigation.ts";
export type {
  SessionCapability,
  SessionListOptions,
  SessionListSnapshot,
  SessionRowObservation,
  SessionRowTarget,
  SessionMessageSubscription,
} from "./session-capability.ts";
export type { SessionPatch, SessionPatchResult } from "./patch.ts";
export { DEFAULT_SESSION_LIST_QUERY, SESSIONS_PAGE_DEFAULT_LIMIT } from "./session-requests.ts";
export { reconcileSessionRunTerminal, type SessionRunTerminal } from "./session-run-terminal.ts";
export { resolveSessionKey } from "./navigation.ts";
export {
  compareSessionRowsByUpdatedAt,
  filterSessionRows,
  filterVisibleSessionRows,
  resolveSessionNavigation,
  sessionMatchesArchivedFilter,
  sessionMatchesVisibleSessionScope,
  scopedAgentIdForSession,
  scopedAgentListParamsForRefreshTarget,
  scopedAgentListParamsForSession,
  scopedAgentParamsForSession,
  visibleSessionMatches,
} from "./navigation.ts";
export type {
  SessionRefreshTarget,
  SessionScopeHost,
  SessionScopeHostWithKey,
} from "./navigation.ts";

export function createSessionCapability(
  gateway: SessionGateway,
  agentSelection: SelectedAgentSource,
  cacheOptions: SessionCacheOptions = {},
): SessionCapability {
  let automaticRosterDeferred = cacheOptions.deferInitialRoster === true;
  let state = createSessionState(cacheOptions.bootRecord);
  let presentation: SessionCapability["presentation"] = { result: null, agentId: null };
  let reconnectListRevision: number | null = null;
  let presentationProfileId =
    gateway.snapshot.phase === "connected"
      ? (gateway.snapshot.selfUser?.id.trim() ?? null)
      : cacheOptions.bootRecord?.profileId;
  const retirePresentation = () => {
    if (presentation.result || state.result || reconnectListRevision !== null) {
      reconnectListRevision = canonicalListRevision + 1;
    }
    presentation = { result: null, agentId: null };
  };
  const cacheLifecycle = createSessionBootSnapshot(gateway, agentSelection, cacheOptions, {
    readState: () => state,
    publish: (next) => {
      // Cache admission and retirement already own credential/profile boundaries.
      roster.retireWarmLists();
      retirePresentation();
      if (next.resultCached) {
        presentation = {
          result: next.result,
          agentId: next.agentId,
          resultCached: true,
          profileId: presentationProfileId,
        };
      }
      publish(next);
    },
  });

  const connection = createGatewayConnectionLifecycle(gateway.snapshot);
  let presentationKey = gatewayPresentationScope(gateway).key;
  const background = async (key: string | object, task: () => Promise<unknown>): Promise<void> => {
    const scope = connection.capture();
    const run = async () => {
      if (scope && connection.isCurrent(scope) && gateway.snapshot.client === scope.client) {
        await task();
      }
    };
    await (cacheOptions.connectionBootstrap?.run(key, run, { background: true }) ?? run());
  };
  const githubPublication = createSessionGitHubPublication({
    connection,
    snapshot: () => gateway.snapshot,
    deletionState: (row) => deletions.deletionState(row.key, row.agentId, row.sessionId),
  });
  const pullRequestSummaries = new Map<string, SessionCatalogPullRequestSummary>();
  const pullRequestEpochs = new Map<string, object>();
  const listeners = new Set<(next: SessionState) => void>();
  const createdListeners = new Set<(key: string) => void>();
  const thinkingClaims = createSessionThinkingClaims(gateway, () => roster.requestRevision);
  let publicationRevision = 0;
  let canonicalListRevision = 0;
  let hydratedClient: SessionGateway["snapshot"]["client"] = null;
  let hydratedSelfUserId: string | null = null;
  let connectionClient = gateway.snapshot.client;
  let sessionEventSubscriptionError: string | null = null;
  let publishedErrorSource: "session-observer" | "operation" | "list" | null = null;

  const notifySubscribers = () => {
    publicationRevision += 1;
    for (const listener of listeners) {
      listener(state);
    }
  };

  const publish = (next: SessionState, errorSource?: "session-observer" | "operation" | "list") => {
    if (next.error === null) {
      publishedErrorSource = null;
    } else if (errorSource || next.error !== state.error) {
      publishedErrorSource = errorSource ?? "operation";
    }
    roster.observations.bindOwner(next.result, next.agentId);
    state = next;
    if (reconnectListRevision === null || canonicalListRevision >= reconnectListRevision) {
      presentation = {
        result: next.result,
        agentId: next.agentId,
        resultCached: next.resultCached,
        profileId: presentationProfileId,
      };
      if (!next.resultCached) {
        reconnectListRevision = null;
      }
    }
    githubPublication.observeRows(next.result?.sessions ?? [], next.agentId);
    notifySubscribers();
  };

  const retirePullRequestSummary = (key: string) => {
    const normalizedKey = key.trim();
    pullRequestEpochs.delete(normalizedKey);
    pullRequestSummaries.delete(normalizedKey);
  };

  // Canonical Gateway rows are the source of truth for everything except the
  // UI-owned facts the capability keeps beside them, so every published result
  // passes through the same permission and in-flight row-intent overlays.
  const decorateRows = (
    result: SessionsListResult | null,
    owner = roster.primaryList(),
  ): SessionsListResult | null => {
    // Row selection cannot undo a newer field fact; pending local choices apply last.
    const projected = permissions.apply(
      result,
      roster.observations.rowRevision,
      owner.scope.agentId,
    );
    const decorated = deletions.apply(mutations.applyRows(projected, owner.scope.agentId), owner);
    roster.observations.inherit(decorated, result);
    return decorated;
  };

  let viewKeys: string[] | null = null;
  const paneParents = new Map<object, { selected: string; parent: string }>();
  const discoveryPanels = new Set<object>();
  let sending = 0;
  let deferredView = false;
  let viewTimer: ReturnType<typeof setTimeout> | undefined;
  const eventParams = (): { eventSessionKeys?: string[] } =>
    gateway.snapshot.hello?.features?.capabilities?.includes("sessions.changed.filter.v1") &&
    !discoveryPanels.size &&
    viewKeys &&
    viewKeys.length <= 4096
      ? {
          eventSessionKeys: [
            ...new Set([
              ...viewKeys,
              ...[...paneParents.values()]
                .filter((pane) => viewKeys?.includes(pane.selected))
                .map((pane) => pane.parent),
            ]),
          ].sort(),
        }
      : {};
  const scheduleViewSubscription = () => {
    clearTimeout(viewTimer);
    if (!gateway.snapshot.hello?.features?.capabilities?.includes("sessions.changed.filter.v1")) {
      return;
    }
    viewTimer = setTimeout(() => {
      const scope = connection.capture();
      if (scope) {
        void sessionEventSubscription.ensure(scope);
      }
    }, 100);
  };
  const sessionEventSubscription = createSessionEventSubscriptionOwner({
    eventParams,
    deferRebind: () => {
      if (!sending) return false;
      deferredView = true;
      return true;
    },
    isCurrent: connection.isCurrent,
    retryDelayMs: sessionRetryDelayMs,
    onError: (scope, error) => {
      if (!connection.isCurrent(scope)) {
        return;
      }
      const previousError = sessionEventSubscriptionError;
      sessionEventSubscriptionError = error;
      if (error !== null) {
        roster.retireWarmLists();
        roster.observations.descriptions.clear();
      }
      const observerOwnsVisibleError = publishedErrorSource === "session-observer";
      if (error !== null && (state.error === null || observerOwnsVisibleError)) {
        publish({ ...state, error }, "session-observer");
      } else if (error === null && observerOwnsVisibleError) {
        publish({ ...state, error: null });
      } else if (previousError !== error) {
        // Query and operation errors must not hide observer transitions from other views.
        notifySubscribers();
      }
      if (previousError !== null && error === null) {
        // Observer outages do not replay events; every held query must close the gap.
        githubPublication.invalidate();
        void roster.refreshAutomatic({
          ...roster.lastOptions(),
          backgroundHydrate: true,
          force: true,
        });
        roster.invalidateManagedLists();
      }
    },
  });

  const permissions = createSessionPermissionProjection(gateway, () => roster);

  const roster = createSessionRosterRefresh({
    automaticRosterDeferred: () => automaticRosterDeferred,
    background,
    connection,
    snapshot: () => gateway.snapshot,
    readState: () => state,
    publish,
    onWarmListsRetired: (agentIds) => {
      const selectedId = agentSelection.state.selectedId;
      if (!presentation.result && selectedId && agentIds.has(normalizeAgentId(selectedId))) {
        notifySubscribers();
      }
    },
    observerError: () => sessionEventSubscriptionError,
    decorate: decorateRows,
    reconcileList: (result, revision, agentId) => {
      const admitted = deletions.reconcileList(
        result ? { ...result, sessions: result.sessions.map(sanitizeSessionRow) } : result,
        revision,
        agentId,
      );
      roster.observations.observeReadRows(admitted?.sessions ?? [], revision, agentId);
      for (const row of admitted?.sessions ?? []) {
        mutations.observeArchiveRead(row);
      }
      const projected = permissions.reconcileList(admitted, revision, agentId);
      roster.observations.inherit(projected, admitted);
      for (const row of admitted?.sessions ?? []) {
        mutations.observePendingFields(
          row,
          row.rowMode
            ? optimisticSessionRowFields.filter((field) => Object.hasOwn(row, field))
            : optimisticSessionRowFields,
          agentId,
        );
      }
      return projected;
    },
    onCanonicalList(result, requestRevision, agentId, observed) {
      githubPublication.observeRows(observed?.sessions ?? result?.sessions ?? [], agentId);
      mutations.settlePrepared(result);
      for (const row of observed?.sessions ?? []) {
        thinkingClaims.settle(row, requestRevision, agentId);
      }
      canonicalListRevision += 1;
    },
  });

  const groups = createSessionGroupCatalog({
    connection,
    notify: notifySubscribers,
    snapshot: () => gateway.snapshot,
    readState: () => state,
    publish,
    refreshRows: () => roster.refresh({ ...roster.lastOptions(), force: true }),
    retryDelayMs: sessionRetryDelayMs,
  });

  const notifyCreated = (key: string, entry?: SessionCreateOutcome["entry"], agentId?: string) => {
    roster.retireWarmLists();
    thinkingClaims.recordCreated(key, entry, agentId);
    for (const listener of createdListeners) {
      listener(key);
    }
  };

  const publishMutation: typeof publish = (next, errorSource) => {
    // A local mutation can complete without an event or successful refresh.
    // Retire inactive windows before exposing its publication to selection.
    roster.retireWarmLists();
    roster.observations.descriptions.clear();
    publish(next, errorSource);
  };

  const publishedRow: typeof roster.observations.publishedRow = (matches) =>
    roster.observations.publishedRow(matches) ??
    presentation.result?.sessions.find((row) => matches(row, presentation.agentId));
  const redecorateLists = () => {
    // Save retained rows before the live list publishes its filtered projection.
    const result = deletions.applyRetained(
      mutations.applyRows(presentation.result, presentation.agentId),
      presentation.agentId,
    );
    roster.redecorateLists();
    if (result !== presentation.result) {
      presentation = { ...presentation, result };
      notifySubscribers();
    }
  };
  const mutations = createSessionMutations({
    connection,
    defer: (intent) => gateway.defer?.(intent) ?? false,
    snapshot: () => gateway.snapshot,
    findRow: (matches) => {
      const row = publishedRow(matches);
      return row ? roster.observations.projectFields(row) : undefined;
    },
    readState: () => state,
    publish: publishMutation,
    copyRow: roster.observations.copyRow,
    stageManagedResults: roster.observations.stageManagedResults,
    reconcileMutation: roster.reconcileMutation,
    publishedRow: (key) => roster.observations.publishedRow((row) => row.key === key),
    archiveFields: roster.observations,
    readRevision: () => roster.requestRevision,
    redecorateLists,
    notifyPendingChange: notifySubscribers,
    notifyCreated,
    clearThink: thinkingClaims.clear,
    suspendThink: thinkingClaims.suspend,
    claimPermissionProjection: permissions.claim,
    capturePatchFields: (target) => capturePatchFields(target),
    retirePullRequestSummary,
  });

  const deletions = createSessionDeletions({
    connection,
    patchNow: mutations.patchNow,
    defer: (intent) => gateway.defer?.(intent) ?? false,
    snapshot: () => gateway.snapshot,
    requestRevision: () => roster.requestRevision,
    readState: () => state,
    publish: publishMutation,
    publishedRow,
    redecorateLists,
    invalidateLists: roster.scheduleEvent,
    reconcileMutation: roster.reconcileMutation,
    reconcilePreviousConnection: mutations.reconcileConfirmedPreviousConnection,
    retire: mutations.retireDeletedSession,
  });

  const { dispose, retireConnection, ...operations } = createSessionScopedOperations({
    connection,
    gateway,
    reconcileMutation: roster.reconcileMutation,
  });

  const capturePullRequestEpoch = (key: string): object => {
    const epoch = {};
    pullRequestEpochs.set(key.trim(), epoch);
    return epoch;
  };

  const { reconcile, captureReconcile, capturePatchFields, reconcileChangedEvent, observeRow } =
    createSessionReconciliation({
      readState: () => state,
      publish,
      connection,
      snapshot: () => gateway.snapshot,
      permissions,
      mutations,
      thinkingClaims,
      decorate: decorateRows,
      deletions,
      githubPublication,
      roster,
    });

  const publishReconciledState = (next: SessionState) => {
    const source = publishedErrorSource ?? "session-observer";
    const error = source === "session-observer" ? sessionEventSubscriptionError : state.error;
    publish({ ...next, error }, source);
  };

  const reconcileRunTerminal = (terminal: SessionRunTerminal): boolean => {
    const captured = roster.captureReconciliation();
    if (captured.scope && !connection.isCurrent(captured.scope)) {
      return false;
    }
    for (const key of terminal.sessionKeys) {
      if (key.trim()) {
        roster.invalidateManagedLists(parseAgentSessionKey(key)?.agentId ?? terminal.agentId, {
          key,
        });
      }
    }
    const previous = state.result;
    const { result, changed, notify } = roster.observations.stageRunTerminal(terminal, captured);
    if (result !== previous) {
      publishReconciledState({ ...state, result });
    }
    notify();
    return changed;
  };

  // Gateway receipts retire shared session state; first-client adoption preserves the admitted boot roster.
  const hydrateRoster = (foreground = false) => {
    const scope = connection.capture();
    if (!scope || automaticRosterDeferred) {
      return;
    }
    void roster
      .bootstrap(
        {
          ...roster.lastOptions(),
          agentId: agentSelection.state.selectedId ?? undefined,
        },
        foreground,
      )
      .then(() => {
        if (connection.isCurrent(scope)) {
          void roster.refreshManagedLists();
        }
      })
      .catch(() => undefined);
  };
  const stopGateway = gateway.subscribe((next) => {
    const previousClient = connectionClient;
    const connected = next.phase === "connected";
    const presentationScope = gatewayPresentationScope(gateway);
    const selfUserId = presentationScope.displayUser?.id.trim() || null;
    const samePresentationScope = presentationKey === presentationScope.key;
    const retainDeferredIntents =
      samePresentationScope && Boolean(next.deferredIntentCount || next.deferredIntentDraining);
    const identityChanged =
      (previousClient !== null && previousClient !== next.client) || !samePresentationScope;
    presentationKey = presentationScope.key;
    const wasConnected = connection.capture() !== null;
    const transportChanged = connection.transition(next);
    if (identityChanged && !transportChanged) {
      connection.invalidate();
    }
    const connectionChanged = transportChanged || identityChanged;
    if (connected && next.selfUser !== undefined) {
      if (presentationProfileId !== undefined && presentationProfileId !== selfUserId) {
        roster.retireWarmLists();
        retirePresentation();
        notifySubscribers();
      }
      presentationProfileId = selfUserId;
    } else if (!connected && !next.client) {
      retirePresentation();
    } else if (!connected && presentation.result && reconnectListRevision === null) {
      // Keep the paired presentation through partial startup reads until the canonical list lands.
      reconnectListRevision = canonicalListRevision + 1;
    }
    roster.observeGateway(next, connectionChanged);
    cacheLifecycle.synchronize(next);
    connectionClient = next.client;
    githubPublication.observeRows([]);
    if (connectionChanged) {
      if (identityChanged) {
        deletions.retireConnection(retainDeferredIntents);
      }
      const hadPullRequestSummaries = pullRequestSummaries.size > 0;
      const hadSubscriptionError = sessionEventSubscriptionError !== null;
      thinkingClaims.reset();
      permissions.clear();
      roster.reset(identityChanged && !retainDeferredIntents);
      sessionEventSubscription.reset();
      sessionEventSubscriptionError = null;
      if (!connected || previousClient !== next.client || wasConnected) {
        retireConnection(previousClient);
      }
      groups.invalidate();
      mutations.retireConnection(retainDeferredIntents);
      pullRequestSummaries.clear();
      pullRequestEpochs.clear();
      // Only queued desired-state changes retain presentation across a replacement client.
      if (identityChanged && !retainDeferredIntents) {
        hydratedClient = null;
        hydratedSelfUserId = null;
        presentationProfileId = selfUserId;
        retirePresentation();
        publish({ ...createSessionState(), resultCached: false, startupPending: false });
      }
      // Client replacement needs a publish; disconnect publishes cleared state below.
      if ((hadPullRequestSummaries || hadSubscriptionError) && connected && next.client) {
        publish({ ...state });
      }
    }
    if (!connected || !next.client) {
      hydratedClient = null;
      hydratedSelfUserId = null;
      publish({
        ...state,
        result: state.resultCached ? state.result : null,
        agentId: state.resultCached ? state.agentId : null,
        loading: false,
        error: null,
        startupPending: false,
        deletedSessions: [],
      });
      return;
    }
    const hydrateConnection = hydratedClient !== next.client;
    if (hydrateConnection || hydratedSelfUserId !== selfUserId) {
      const scope = connection.capture();
      if (!scope) {
        return;
      }
      hydratedClient = scope.client;
      hydratedSelfUserId = selfUserId;
      if (!hydrateConnection) {
        // Identity updates refresh the current roster without displacing queued picker intent.
        roster.scheduleEvent();
        return;
      }
      // Register events before delaying bulk metadata; its later read reconciles
      // anything observed while the selected transcript was loading.
      void sessionEventSubscription.ensure(scope);
      hydrateRoster();
      if (automaticRosterDeferred) {
        void roster.refreshManagedLists();
      }
    }
  });

  const stopSelection = watchSelectedAgent(agentSelection, (nextAgentId, foreground) => {
    retirePresentation();
    notifySubscribers();
    // Selection publishes before Gateway hydration. A new connection bootstraps
    // the current selection; route changes on a hydrated connection replace its roster.
    if (!automaticRosterDeferred && nextAgentId && hydratedClient === gateway.snapshot.client) {
      void roster.refreshSelection(() => agentSelection.state.selectedId, foreground);
    }
  });

  const stopEvents = gateway.subscribeEvents((event) => {
    if (event.event === CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT) {
      githubPublication.observePullRequests(event.payload);
      return;
    }
    const listInvalidated = isSessionListInvalidation(event);
    if (event.event === "chat.metadata.changed" || listInvalidated) {
      roster.observations.descriptions.clear();
      if (listInvalidated) {
        roster.scheduleEvent();
      }
      return;
    }
    if (event.event !== "sessions.changed" && event.event !== "session.message") {
      return;
    }
    roster.observations.descriptions.invalidateEvent(event.payload);
    const payload = event.payload as {
      agentId?: unknown;
      reason?: unknown;
      session?: unknown;
    } | null;
    // Recaps are opt-in Activity data; shared session queries never include them.
    if (event.event === "sessions.changed" && payload?.reason === "activity-summary") {
      roster.observations.captureEventDelivery(connection.capture()).deliver(event);
      return;
    }
    const canApplySnapshot = roster.canApplyPrimarySnapshot(event.payload);
    const eventObservation = roster.captureEvent(event.payload);
    const { eventInfo, reconciled, claimChanged, notifyManaged, notifyEvent } =
      reconcileChangedEvent(event.payload, eventObservation, roster.lastOptions().archivedFilter);
    if (eventObservation.scope && !connection.isCurrent(eventObservation.scope)) {
      return;
    }
    const status = eventInfo?.status;
    const runEnded = eventInfo?.hasActiveRun === false || (status != null && status !== "running");
    const isTerminalMessage = event.event === "session.message" && runEnded;
    const primarySnapshotApplied = reconciled.applied && canApplySnapshot;
    if (
      claimChanged ||
      (eventInfo?.archived !== null && !isTerminalMessage) ||
      (!isTerminalMessage &&
        reconciled.applied &&
        (reconciled.result !== state.result || reconciled.deletedKey)) ||
      primarySnapshotApplied
    ) {
      const result = decorateRows(reconciled.result);
      if (claimChanged || result !== state.result) {
        publishReconciledState({ ...state, result });
      }
    }
    notifyManaged?.();
    if (eventObservation.scope && !connection.isCurrent(eventObservation.scope)) {
      return;
    }
    if (payload?.reason === "groups") {
      groups.invalidate();
      void background(groups.load, () => groups.load());
    }
    if (event.event === "session.message" && !runEnded) {
      notifyEvent?.(event);
      return;
    }
    roster.scheduleEvent({
      agentId:
        eventInfo?.agentId ??
        parseAgentSessionKey(eventInfo?.key)?.agentId ??
        (typeof payload?.agentId === "string" ? payload.agentId : undefined),
      primarySnapshotApplied,
      affectsPrimary: eventObservation.affectsPrimary,
      affectedLists: eventObservation.lists,
    });
    notifyEvent?.(event);
  });

  return {
    setAutomaticRosterDeferred(deferred) {
      if (automaticRosterDeferred === deferred) {
        return;
      }
      automaticRosterDeferred = deferred;
      if (!deferred) {
        hydrateRoster(true);
      }
    },
    holdEventRebind() {
      sending++;
      return () => {
        if (--sending === 0 && deferredView) {
          deferredView = false;
          scheduleViewSubscription();
        }
      };
    },
    setEventParent(owner, selected, parent) {
      if (selected && parent) {
        paneParents.set(owner, { selected, parent });
      } else if (!paneParents.delete(owner)) {
        return;
      }
      scheduleViewSubscription();
    },
    setEventViewKeys(keys) {
      const next = keys ? [...new Set(keys)].sort() : null;
      if (JSON.stringify(viewKeys) !== JSON.stringify(next)) {
        viewKeys = next;
        scheduleViewSubscription();
      }
    },
    setEventDiscoveryPanel(owner, visible) {
      if (discoveryPanels.has(owner) !== visible) {
        if (visible) {
          discoveryPanels.add(owner);
        } else {
          discoveryPanels.delete(owner);
        }
        scheduleViewSubscription();
      }
    },
    get revision() {
      return publicationRevision;
    },
    get state() {
      return state;
    },
    get eventSubscriptionError() {
      return sessionEventSubscriptionError;
    },
    get canonicalListError() {
      return publishedErrorSource === "list" ? state.error : null;
    },
    get presentation() {
      return presentation.result
        ? presentation
        : (roster.selectionPresentation(agentSelection.state.selectedId) ?? presentation);
    },
    get canonicalListRevision() {
      return canonicalListRevision;
    },
    get canonicalListReady() {
      return canonicalListRevision > 0 && reconnectListRevision === null;
    },
    githubPublication,
    get cachedRoutingDefaults() {
      return cacheLifecycle.routingDefaults;
    },
    whenCachedRosterSettled: () => cacheLifecycle.settled,
    captureBootRoster: () =>
      connection.capture() &&
      reconnectListRevision === null &&
      isPrimarySessionListQuery(roster.lastOptions())
        ? captureBootRoster(state)
        : null,
    captureConnectionScope: connection.capture,
    isConnectionScopeCurrent: connection.isCurrent,
    describe: roster.observations.descriptions.describe,
    list: roster.list,
    observeList: roster.observeList,
    listSnapshot: roster.listSnapshot,
    subscribeList: (scope, listener) =>
      roster.isPrimaryList(scope)
        ? registerListener(listeners, () => listener(roster.listSnapshot(scope)))
        : roster.subscribeList(scope, listener),
    refreshList: roster.refreshList,
    wakeList: roster.wakeList,
    reconcile,
    captureReconcile,
    observeRow,
    inheritRow: roster.observations.inheritRow,
    projectRows: roster.observations.projectRows,
    // Answer/finishing progress can precede the final stream tail. Only the
    // shared run owner settles roster activity, including passive sessions.
    isRunVisuallyActive: isSessionRunStateActive,
    reconcileRunTerminal,
    refresh: roster.refresh,
    invalidate: roster.scheduleEvent,
    refreshReplacement: roster.refreshReplacement,
    reconcileMutation: roster.reconcileMutation,
    capturePermissionObservation: permissions.capture,
    createResult: mutations.createResult,
    create: mutations.create,
    ...operations,
    patch: mutations.patch,
    patchMany: mutations.patchMany,
    acknowledgeHiddenRuns: mutations.acknowledgeHiddenRuns,
    archiveVisibility: mutations.archiveVisibility,
    beginArchive: mutations.beginArchive,
    assignOwner: mutations.assignOwner,
    setInvolvement: mutations.setInvolvement,
    retireModelOverride: mutations.retireModelOverride,
    think: thinkingClaims.get,
    settingsPreview: mutations.settingsPreview,
    patchRowLocal: mutations.patchRowLocal,
    isPreparedWorkSession: mutations.isPreparedWorkSession,
    pullRequestSummary: (key) => pullRequestSummaries.get(key.trim()),
    capturePullRequestEpoch,
    setPullRequestSummary(key, summary, epoch) {
      const normalizedKey = key.trim();
      if (!normalizedKey || pullRequestSummaries.get(normalizedKey) === summary) {
        return;
      }
      if (epoch !== undefined && pullRequestEpochs.get(normalizedKey) !== epoch) {
        return;
      }
      if (summary) {
        pullRequestSummaries.set(normalizedKey, summary);
      } else {
        pullRequestSummaries.delete(normalizedKey);
      }
      publish({ ...state });
    },
    delete: deletions.delete,
    deleteMany: deletions.deleteMany,
    deletionState: deletions.deletionState,
    reset: mutations.reset,
    groupsLoad: groups.load,
    get pendingSectionOrder() {
      return groups.pendingSectionOrder;
    },
    groupsStatus: groups.status,
    groupsInvalidate: groups.invalidate,
    groupsCreate: groups.create,
    groupsPut: groups.put,
    groupsRename: groups.rename,
    groupsUpdate: groups.update,
    groupsDelete: groups.delete,
    subscribeCreated: (listener) => registerListener(createdListeners, listener),
    subscribe: (listener) => registerListener(listeners, listener),
    dispose() {
      retirePresentation();
      cacheLifecycle.dispose();
      githubPublication.clear();
      roster.dispose();
      dispose();
      connection.dispose();
      groups.dispose();
      hydratedClient = null;
      hydratedSelfUserId = null;
      mutations.dispose();
      permissions.clear();
      deletions.clear();
      pullRequestSummaries.clear();
      pullRequestEpochs.clear();
      clearTimeout(viewTimer);
      sessionEventSubscription.dispose();
      stopGateway();
      stopSelection();
      stopEvents();
      createdListeners.clear();
      listeners.clear();
    },
  };
}
