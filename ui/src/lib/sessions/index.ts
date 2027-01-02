import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionCatalogPullRequestSummary } from "../../../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import { CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT } from "../../../../src/gateway/control-ui-contract.js";
import { registerListener } from "../../../../src/shared/listeners.js";
import type { SessionsListResult } from "../../api/types.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { type SelectedAgentSource, watchSelectedAgent } from "../agents/watch-selected-agent.ts";
import { createGatewayConnectionLifecycle } from "../gateway-connection-lifecycle.ts";
import { isSessionRunStateActive } from "../session-run-state.ts";
import type { SessionCreateOutcome } from "./create.ts";
import { deliverToSessionListener } from "./listener-delivery.ts";
import { captureBootRoster } from "./session-boot-roster.ts";
import { createSessionBootSnapshot } from "./session-boot-snapshot.ts";
import {
  createSessionState,
  type SessionCacheOptions,
  type SessionCapability,
  type SessionConnectionScope,
  type SessionGateway,
  type SessionState,
} from "./session-capability.ts";
import { createSessionDeletions } from "./session-deletions.ts";
import { createSessionEventSubscriptionOwner } from "./session-event-subscription.ts";
import { createSessionGitHubPublication } from "./session-github-publication.ts";
import { createSessionGroupCatalog } from "./session-group-catalog.ts";
import { isSubagentSessionKey, normalizeAgentId, parseAgentSessionKey } from "./session-key.ts";
import {
  agentActivityKeys,
  isPrimarySessionListQuery,
  isSessionListInvalidation,
} from "./session-list-query.ts";
import { createSessionMutations } from "./session-mutations.ts";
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
    if (cacheOptions.connectionBootstrap) {
      await cacheOptions.connectionBootstrap.run(key, run, { background: "startup" });
      return;
    }
    if (!scope) {
      return;
    }
    while (connection.isCurrent(scope)) {
      const reply = pendingReconnectReply(scope.client);
      if (!reply) {
        break;
      }
      if (!(await reply)) {
        return;
      }
    }
    await run();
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
  /** Moves when a per-row fact outside the rows changes: see sidebarFactsRevision. */
  let sidebarFacts = { key: "", revision: 0 };
  let canonicalListRevision = 0;
  let canonicalListScopeKey: number | undefined;
  let hydratedClient: SessionGateway["snapshot"]["client"] = null;
  let hydratedSelfUserId: string | null = null;
  let connectionClient = gateway.snapshot.client;
  let sessionEventSubscriptionError: string | null = null;
  let publishedErrorSource: "session-observer" | "operation" | "list" | null = null;

  const notifySubscribers = () => {
    publicationRevision += 1;
    for (const listener of listeners) {
      deliverToSessionListener(() => listener(state));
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

  const decorateRows = (
    result: SessionsListResult | null,
    owner = roster.primaryList(),
  ): SessionsListResult | null => {
    const projected = permissions.apply(
      result,
      roster.observations.rowRevision,
      owner.scope.agentId,
    );
    let decorated = deletions.apply(mutations.applyRows(projected, owner.scope.agentId), owner);
    if (decorated?.agentActivity) {
      const previous = decorated.activityExclusions;
      const excluded = new Map<string, "hidden" | "removed">();
      for (const item of decorated.agentActivity) {
        const { agentId } = item;
        for (const key of agentActivityKeys(item)) {
          if (!key || excluded.has(key)) {
            continue;
          }
          const involvement = owner.scope.involvingMe && mutations.pendingInvolvement(key, agentId);
          if (involvement ? involvement.next : previous?.get(key) === "hidden") {
            excluded.set(key, "hidden");
          } else if (deletions.deletionState(key, agentId) || mutations.archiveVisibility(key)) {
            excluded.set(key, "removed");
          }
        }
      }
      if (
        (previous?.size ?? 0) !== excluded.size ||
        ![...excluded].every(([key, reason]) => previous?.get(key) === reason)
      ) {
        decorated = { ...decorated, activityExclusions: excluded };
      }
    }
    roster.observations.inherit(decorated, result);
    return decorated;
  };

  const scheduleSessionEventSubscription = (
    scope: SessionConnectionScope,
    task: () => Promise<void>,
  ) =>
    pendingReconnectReply(scope.client)
      ? background(scope, async () => {
          if (connection.isCurrent(scope)) {
            await task();
          }
        })
      : task();
  const sessionEventSubscription = createSessionEventSubscriptionOwner({
    isCurrent: connection.isCurrent,
    schedule: scheduleSessionEventSubscription,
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
        notifySubscribers();
      }
      if (previousError !== null && error === null) {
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
    initialRosterVisible: cacheOptions.initialRosterVisible,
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
    reconcileList: (result, revision, agentId, archived = false) => {
      const admitted = deletions.reconcileList(
        result ? { ...result, sessions: result.sessions.map(sanitizeSessionRow) } : result,
        revision,
        agentId,
      );
      roster.observations.observeReadRows(admitted?.sessions ?? [], revision, agentId, archived);
      for (const row of admitted?.sessions ?? []) {
        mutations.observeArchiveRead(row);
      }
      const projected = permissions.reconcileList(admitted, revision, agentId);
      roster.observations.inherit(projected, admitted);
      for (const row of admitted?.sessions ?? []) {
        mutations.observePendingFields(row, agentId);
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
      canonicalListScopeKey = gatewayPresentationScope(gateway).key;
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
    roster.retireWarmLists();
    roster.observations.descriptions.clear();
    publish(next, errorSource);
  };

  const publishedRow: typeof roster.observations.publishedRow = (matches) =>
    roster.observations.publishedRow(matches) ??
    presentation.result?.sessions.find((row) => matches(row, presentation.agentId));
  const redecorateLists = () => {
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
    if (terminal.runId && !isSessionRunStateActive(terminal)) {
      cacheOptions.connectionBootstrap?.completeReply(terminal.sessionKeys, terminal.runId);
    }
    return changed;
  };

  const stopGateway = gateway.subscribe((next) => {
    const previousClient = connectionClient;
    const connected = next.phase === "connected";
    const retired = !next.client || next.accessLost || next.client.offlineRecoveryRetired;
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
    } else if (!connected && (retired || presentation.resultCached)) {
      retirePresentation();
    } else if (!connected && presentation.result && reconnectListRevision === null) {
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
      if (identityChanged && !retainDeferredIntents) {
        hydratedClient = null;
        hydratedSelfUserId = null;
        presentationProfileId = selfUserId;
        retirePresentation();
        publish({ ...createSessionState(), resultCached: false, startupPending: false });
      }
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
        roster.scheduleEvent();
        return;
      }
      void scheduleSessionEventSubscription(scope, () => sessionEventSubscription.ensure(scope));
      void roster
        .bootstrap(
          {
            ...roster.lastOptions(),
            agentId: agentSelection.state.selectedId ?? undefined,
          },
          canonicalListScopeKey === presentationScope.key,
        )
        .then(() => {
          if (connection.isCurrent(scope)) {
            void roster.refreshManagedLists();
          }
        })
        .catch(() => undefined);
    }
  });

  const stopSelection = watchSelectedAgent(agentSelection, (nextAgentId, foreground) => {
    retirePresentation();
    notifySubscribers();
    if (nextAgentId && hydratedClient === gateway.snapshot.client) {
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
    const session = asOptionalRecord(payload?.session);
    roster.scheduleEvent({
      agentId:
        eventInfo?.agentId ??
        parseAgentSessionKey(eventInfo?.key)?.agentId ??
        (typeof payload?.agentId === "string" ? payload.agentId : undefined),
      primarySnapshotApplied,
      affectsPrimary: eventObservation.affectsPrimary,
      affectedLists: eventObservation.lists,
      workingOwners:
        isSubagentSessionKey(eventInfo?.key) &&
        (status === "queued" || status === "running" || eventInfo?.hasActiveRun === true) &&
        Array.isArray(session?.childOwnerSessionKeys)
          ? session.childOwnerSessionKeys
          : undefined,
      readAt:
        session?.unread === false &&
        payload?.reason === "patch" &&
        typeof session.lastReadAt === "number"
          ? session.lastReadAt
          : undefined,
    });
    notifyEvent?.(event);
  });

  return {
    get revision() {
      return publicationRevision;
    },
    get sidebarFactsRevision() {
      const factsKey = [
        ...[...pullRequestSummaries].map(
          ([key, summary]) => `pr\0${key}\0${summary.state}\0${summary.numbers.join(",")}`,
        ),
        ...mutations.sidebarFacts(),
        ...deletions.facts(),
      ]
        .toSorted()
        .join("\n");
      if (factsKey !== sidebarFacts.key) {
        sidebarFacts = { key: factsKey, revision: sidebarFacts.revision + 1 };
      }
      return sidebarFacts.revision;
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
      if (reconnectListRevision !== null && !presentation.resultCached) {
        const { result, agentId: owner } = presentation;
        const sessions = result?.sessions.flatMap(({ key, kind, agentId, sessionId }) => {
          const target = { key, kind, agentId, sessionId };
          const edit = mutations.applyRow(target, owner);
          return edit === target ? [] : [edit];
        });
        if (!result || !sessions?.length || gateway.snapshot.phase === "connected") {
          return { result: null, agentId: null };
        }
        const { ts, path, defaults } = result;
        return { agentId: owner, result: { ts, path, defaults, count: sessions.length, sessions } };
      }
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
    setNavigationRosterVisible: roster.setNavigationRosterVisible,
    setBackgroundLists: roster.setBackgroundLists,
    subscribeList: (scope, listener) => {
      if (!roster.isPrimaryList(scope)) {
        return roster.subscribeList(scope, listener);
      }
      const notify = () => listener(roster.listSnapshot(scope));
      const stop = registerListener(listeners, notify);
      roster.setPrimaryDemand(notify, true);
      return () => {
        stop();
        roster.setPrimaryDemand(notify, false);
      };
    },
    refreshList: roster.refreshList,
    wakeList: roster.wakeList,
    reconcile,
    captureReconcile,
    observeRow,
    inheritRow: roster.observations.inheritRow,
    projectRows: roster.observations.projectRows,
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
    sidebarRootPreview: mutations.sidebarRootPreview,
    patchMany: mutations.patchMany,
    acknowledgeHiddenRuns: mutations.acknowledgeHiddenRuns,
    archiveVisibility: mutations.archiveVisibility,
    beginArchive: mutations.beginArchive,
    assignOwner: mutations.assignOwner,
    setInvolvement: mutations.setInvolvement,
    isModelPatchPending: mutations.isModelPatchPending,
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
      sessionEventSubscription.dispose();
      stopGateway();
      stopSelection();
      stopEvents();
      createdListeners.clear();
      listeners.clear();
    },
  };
}
