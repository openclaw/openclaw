import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewaySessionRow } from "../../api/types.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  projectSessionResultRows,
  readSessionChangedEvent,
  reconcileSessionHistory,
} from "../../lib/sessions/reconcile.ts";
import type {
  SessionCapability,
  SessionRowObservation,
} from "../../lib/sessions/session-capability.ts";
import {
  areUiSessionKeysEquivalent,
  buildAgentMainSessionKey,
  isUiSelectedGlobalSessionKey,
  resolveUiConfiguredMainKey,
  parseAgentSessionKey,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import { parseSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import { resolveUiSessionPlacementParentKey } from "../../lib/sessions/sidebar-placement.ts";
import { isChatHistoryDenied } from "./chat-history-retry.ts";
import { commitCurrentChatHistorySnapshot } from "./chat-history-snapshot.ts";
import {
  chatHistoryRequests,
  resetChatHistoryProjection,
  retireChatHistoryRead,
} from "./chat-history-state.ts";
import { resolveChatPaneParentSession } from "./chat-pane-header-identity.ts";
import { ChatPaneSessionCreation } from "./chat-pane-session-creation.ts";
import {
  applySelectedSessionProjection,
  createSessionObservationRefresh,
} from "./chat-pane-state.ts";
import { holdProviderReviewQueuedInputs } from "./chat-provider-review.ts";
import { stopChatRealtimeTalk } from "./chat-realtime.ts";
import { flushChatQueueForEvent, resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { syncChatSending } from "./chat-send-state.ts";
import { readChatSessionCommands } from "./chat-session-commands.ts";
import type { ChatSessionStateSnapshot } from "./chat-session-state-snapshot.ts";
import {
  handlePageGatewayEvent,
  reconcileChatRunAfterSessionPublication,
} from "./chat-state-events.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import { getChatSessionProjection } from "./history-merge.ts";
import { replayPendingChatAbort } from "./run-lifecycle.ts";
import { cacheChatSessionSnapshot, readChatSessionSnapshot } from "./session-message-cache.ts";

function applyObservedChatSessionRow(
  state: ChatPageHost,
  row: GatewaySessionRow | null,
  observedSessionId: string | null,
  retireSessionMutations: () => void,
): void {
  const selectedAgentId = resolveChatAgentId(state);
  if (!row) {
    retireSessionMutations();
    const result = state.sessionsResult;
    if (!result || state.sessionsResultAgentId !== selectedAgentId) {
      return;
    }
    const sessions = result.sessions.filter(
      (candidate) =>
        !visibleSessionMatches(state, candidate.key, candidate.agentId) ||
        (observedSessionId !== null && candidate.sessionId !== observedSessionId),
    );
    if (sessions.length === result.sessions.length) {
      return;
    }
    state.sessionsResult = { ...result, sessions, count: sessions.length };
    return;
  }
  if (!visibleSessionMatches(state, row.key, row.agentId ?? selectedAgentId)) {
    return;
  }
  const current = state.sessionsResultAgentId === selectedAgentId ? state.sessionsResult : null;
  const existing = row.sessionId
    ? current?.sessions.find(
        (candidate) =>
          candidate.sessionId === row.sessionId &&
          visibleSessionMatches(state, candidate.key, candidate.agentId),
      )
    : undefined;
  const projected =
    existing && existing.key !== row.key
      ? state.sessions.inheritRow({ ...row, key: existing.key }, row)
      : row;
  const result =
    current && existing
      ? projectSessionResultRows(
          current,
          current.sessions.map((candidate) => (candidate === existing ? projected : candidate)),
        )
      : reconcileSessionHistory(
          current,
          row,
          undefined,
          {
            resultAgentId: selectedAgentId,
            selectedGlobalAgentId: selectedAgentId,
            archivedFilter: row.archived ? "all" : state.sessionsArchivedFilter,
          },
          false,
          { project: (next, previous) => state.sessions.inheritRow(next, row, previous) },
        );
  if (row.providerReview) {
    holdProviderReviewQueuedInputs(state, row.key, row.agentId ?? selectedAgentId);
    if (
      state.realtimeTalk.snapshot.realtimeTalkSession ||
      state.realtimeTalk.snapshot.realtimeTalkActive ||
      state.realtimeTalk.snapshot.realtimeTalkUseSystemDefault
    ) {
      stopChatRealtimeTalk(state, { preserveConversation: true });
    }
  }
  const previous = current?.sessions.find((candidate) =>
    visibleSessionMatches(state, candidate.key, candidate.agentId),
  );
  if (previous && previous.sessionId !== row.sessionId) {
    retireSessionMutations();
  }
  state.sessionsResult = result;
  state.sessionsResultAgentId = selectedAgentId;
}

export abstract class ChatPaneSessionObservation extends ChatPaneSessionCreation {
  protected cachedSessionState() {
    const state = this.state;
    if (!state || !this.ownsChatSnapshot({ sessionKey: state.sessionKey })) {
      return undefined;
    }
    const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, {
      sessionKey: state.sessionKey,
    });
    return snapshot?.sessionId === state.currentSessionId ? snapshot?.sessionState : undefined;
  }

  protected cachedSessionStatePending() {
    return (
      !this.state?.connected ||
      (!this.resourceSessionObservation()?.hasObserved &&
        (!selectedChatSessionRow(this.state) || this.state.sessions.state.resultCached))
    );
  }

  protected displayedParentSession(row: GatewaySessionRow | undefined) {
    const parent = this.observedParentSessionRow();
    const current = resolveChatPaneParentSession(row, parent ? [parent] : []);
    if (
      current ||
      this.parentSessionObservation?.observation?.hasObserved ||
      (this.subagentReader?.globalParentAgentId &&
        resolveUiSessionPlacementParentKey(row) === "global")
    ) {
      return current;
    }
    const cached =
      resolveChatPaneParentSession(row, this.state?.sessionsResult?.sessions ?? []) ??
      this.cachedSessionState()?.parentSession;
    if (
      cached &&
      this.context.sessions.deletionState(
        cached.key,
        parseAgentSessionKey(cached.key)?.agentId ?? resolveChatAgentId(this.state!),
      )
    ) {
      return null;
    }
    return (this.cachedSessionStatePending() &&
      !row?.sidebarRoot &&
      !row?.sidebarParentHidden &&
      !row?.sidebarParentKey) ||
      resolveUiSessionPlacementParentKey(row) === cached?.key
      ? (cached ?? null)
      : null;
  }

  protected cacheSessionState(patch: Partial<ChatSessionStateSnapshot> = {}) {
    const state = this.state;
    if (!state || !this.ownsChatSnapshot({ sessionKey: state.sessionKey })) {
      return;
    }
    const target = { sessionKey: state.sessionKey };
    const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, target);
    if (!snapshot?.sessionState || snapshot.sessionId !== state.currentSessionId) {
      return;
    }
    const parentSession = this.displayedParentSession(selectedChatSessionRow(state));
    const sessionState = { ...snapshot.sessionState, ...patch, parentSession };
    if (JSON.stringify(snapshot.sessionState) !== JSON.stringify(sessionState)) {
      cacheChatSessionSnapshot(state.chatMessagesBySession, state, target, {
        ...snapshot,
        sessionState,
      });
    }
  }
  private canonicalSessionList?: {
    sessions: SessionCapability;
    revision: number;
    outboxState?: string;
  };

  protected transcriptSessionProps(selectedSession: GatewaySessionRow | undefined) {
    const state = this.state;
    if (!state || parseCatalogSessionKey(state.sessionKey)) {
      return { selectedSession: undefined };
    }
    const observation = this.resourceSessionObservation();
    const session = selectedSession ?? observation?.row ?? undefined;
    const skillCommands = readChatSessionCommands(state);
    if (
      !this.ownsChatSnapshot({ sessionKey: state.sessionKey }) ||
      observation?.hasObserved ||
      (session && !state.sessions.state.resultCached)
    ) {
      return { selectedSession: session, skillCommands };
    }
    const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, {
      sessionKey: state.sessionKey,
    });
    return {
      selectedSession: session,
      skillCommands,
      transcriptMetadata:
        snapshot?.sessionId === state.currentSessionId ? snapshot?.transcriptMetadata : undefined,
    };
  }

  protected applySessionsState(stateValue: SessionCapability["state"]) {
    const state = this.state;
    if (!state) {
      return;
    }
    const canonicalListRevision = this.context.sessions.canonicalListRevision;
    const previousCanonical = this.canonicalSessionList;
    const canonicalListPublished =
      previousCanonical?.sessions === this.context.sessions &&
      canonicalListRevision > previousCanonical.revision;
    const selectedSessionDeleted = this.context.sessions.deletionState(
      state.sessionKey,
      resolveChatAgentId(state),
    );
    const presentation = this.context.sessions.presentation;
    if (
      !isUiSelectedGlobalSessionKey(state, state.sessionKey) ||
      presentation.agentId === resolveChatAgentId(state)
    ) {
      state.sessionsResult = presentation.result;
      state.sessionsResultAgentId = presentation.agentId;
    }
    this.projectObservedSessionRow();
    state.sessionsLoading = stateValue.loading;
    state.sessionsError = stateValue.error;
    if (state.connected && state.pendingAbort) {
      void replayPendingChatAbort(state);
    }
    this.refreshSwarmRoster();
    const selectedSession = selectedChatSessionRow(state);
    if (state.client && pendingReconnectReply(state.client)) {
      this.synchronizeForegroundTranscript();
    }
    if (
      (!stateValue.resultCached || this.resourceSessionObservation()?.hasObserved) &&
      selectedSession?.sessionId &&
      selectedSession.sessionId === state.currentSessionId &&
      this.ownsChatSnapshot({ sessionKey: state.sessionKey })
    ) {
      commitCurrentChatHistorySnapshot(state, undefined, selectedSession);
      this.cacheSessionState();
    }
    const outboxState = selectedSession
      ? JSON.stringify([
          state.sessionKey,
          resolveChatAgentId(state),
          selectedSession.sessionId,
          selectedSession.status,
          isSessionRunStateActive(selectedSession),
          selectedSession.lastRunId,
          selectedSession.activeLeafEntryId,
        ])
      : undefined;
    this.canonicalSessionList = {
      sessions: this.context.sessions,
      revision: canonicalListRevision,
      outboxState: canonicalListPublished
        ? outboxState
        : previousCanonical?.sessions === this.context.sessions
          ? previousCanonical.outboxState
          : undefined,
    };
    if (applySelectedSessionProjection(state, selectedSession)) {
      if (this.presented) {
        this.markSessionRead(selectedSession);
      }
    }
    this.syncSessionSuggestionTarget(
      resolveChatAgentId(state) ?? stateValue.agentId ?? "main",
      selectedSession,
    );
    if (selectedSessionDeleted) {
      const agentId = resolveChatAgentId(state);
      this.onSessionDeleted?.(
        this.paneId,
        state.sessionKey,
        buildAgentMainSessionKey({
          agentId,
          mainKey: resolveUiConfiguredMainKey({
            agentsList: this.context.agents.state.agentsList,
            hello: this.context.gateway.snapshot.hello,
          }),
        }),
        selectedSessionDeleted === "pending",
      );
      return;
    }
    const reconciledLocalCompletion = reconcileChatRunAfterSessionPublication(
      state,
      this.presented,
    );
    this.reconcileWaitingApprovalSnapshot();
    if (reconciledLocalCompletion) {
      void resumeStoredChatOutboxes(state);
      return;
    }
    if (
      canonicalListPublished &&
      previousCanonical?.outboxState !== outboxState &&
      selectedSession &&
      !isSessionRunStateActive(selectedSession) &&
      state.chatQueue.length > 0
    ) {
      void flushChatQueueForEvent(state);
    }
  }

  private publishParentRow?: () => void;
  readonly parentSession = {
    read: () => this.observedParentSessionRow(),
    subscribe: (listener: () => void) => {
      this.publishParentRow = listener;
      return () => {
        this.publishParentRow = undefined;
      };
    },
  };

  private sessionObservation: {
    confirmedTitleSessionId?: string;
    retryFailedRead: () => void;
    matchesPane: () => boolean;
    observation: SessionRowObservation | null;
  } | null = null;

  private parentSessionObservation: {
    retryFailedRead: () => void;
    matchesPane: () => boolean;
    observation: SessionRowObservation | null;
  } | null = null;

  protected resumeConfirmedRouteWork(routeResolutionChanged?: boolean): void {
    const state = this.state;
    if (!routeResolutionChanged || this.routeResolutionPending || !state) {
      return;
    }
    void resumeStoredChatOutboxes(state);
  }

  protected observedParentSessionRow(): GatewaySessionRow | null {
    const binding = this.parentSessionObservation;
    return binding?.matchesPane() && binding.observation?.isCurrent()
      ? binding.observation.row
      : null;
  }

  private modelParentRevision?: string;

  private parentAgentId(key: string, state: ChatPageHost) {
    return key === "global" && this.subagentReader?.globalParentAgentId
      ? this.subagentReader.globalParentAgentId
      : (parseAgentSessionKey(key)?.agentId ?? resolveChatAgentId(state));
  }

  protected refreshInheritedModel(payload: unknown) {
    const state = this.state;
    const selected = this.resourceSessionObservation()?.row;
    const key = selected?.parentSessionKey;
    if (
      !state?.connected ||
      !state.client ||
      !key ||
      (selected.modelOverrideSource != null && selected.modelOverrideSource !== "inherited")
    ) {
      return;
    }
    const changed = readSessionChangedEvent(payload);
    if (
      !changed ||
      !uiConversationMatches(
        state,
        key,
        changed.key,
        changed.agentId,
        this.parentAgentId(key, state),
      )
    ) {
      return;
    }
    const session = asNullableRecord(asNullableRecord(payload)?.session);
    const revision =
      typeof session?.sessionModelRevision === "string"
        ? JSON.stringify([state.sessionKey, key, session.sessionModelRevision])
        : undefined;
    if (revision && revision === this.modelParentRevision) {
      return;
    }
    this.modelParentRevision = revision;
    invalidateChatMetadataStore(
      state.client,
      { sessionKey: state.sessionKey, agentId: resolveChatAgentId(state) ?? undefined },
      undefined,
      "refresh",
      { commandsChanged: false, refreshSessionFacts: true },
    );
  }

  private retireParentSessionObservation() {
    const previous = this.parentSessionObservation;
    this.parentSessionObservation = null;
    previous?.observation?.dispose();
    if (previous) {
      this.publishParentRow?.();
    }
  }

  private synchronizeParentSessionObservation() {
    const state = this.state;
    const selected = this.resourceSessionObservation();
    const key = resolveUiSessionPlacementParentKey(selected?.row);
    if (
      !state?.connected ||
      !selected ||
      !key ||
      areUiSessionKeysEquivalent(key, state.sessionKey)
    ) {
      this.retireParentSessionObservation();
      return;
    }
    const previous = this.parentSessionObservation;
    if (previous?.matchesPane() && previous.observation?.isCurrent()) {
      previous.retryFailedRead();
      return;
    }
    this.retireParentSessionObservation();
    const sessions = this.context.sessions;
    const client = state.client;
    if (!client) {
      return;
    }
    const agentId = this.parentAgentId(key, state);
    const binding: NonNullable<ChatPaneSessionObservation["parentSessionObservation"]> = {
      retryFailedRead: () => refresh.retryFailedRead(),
      matchesPane: () =>
        this.state === state &&
        state.connected &&
        state.client === client &&
        this.resourceSessionObservation() === selected &&
        this.parentAgentId(key, state) === agentId &&
        resolveUiSessionPlacementParentKey(selected.row) === key,
      observation: null,
    };
    const current = () => this.parentSessionObservation === binding && binding.matchesPane();
    const refresh = createSessionObservationRefresh(
      sessions,
      { key, agentId },
      client,
      current,
      () => binding.observation,
      true,
    );
    this.parentSessionObservation = binding;
    binding.observation = sessions.observeRow(
      { key, agentId },
      (_row, notification) => {
        if (!current()) {
          return;
        }
        this.cacheSessionState();
        this.publishParentRow?.();
        if (
          !notification?.eventPending &&
          binding.observation &&
          !binding.observation.isCurrent()
        ) {
          this.synchronizeParentSessionObservation();
        }
      },
      {
        onInvalidate: refresh.refresh,
        onEvent: () => {
          if (current() && !binding.observation?.isCurrent()) {
            this.synchronizeParentSessionObservation();
          }
        },
      },
    );
    if (!current()) {
      binding.observation.dispose();
    } else {
      this.cacheSessionState();
      this.publishParentRow?.();
      refresh.refresh();
    }
  }

  protected resourceSessionObservation(): SessionRowObservation | null {
    const binding = this.sessionObservation;
    return binding?.matchesPane() && binding.observation?.isCurrent() ? binding.observation : null;
  }

  protected confirmedReconnectTitleRow() {
    const sessionId = this.sessionObservation?.confirmedTitleSessionId;
    if (!sessionId || this.context.sessions.canonicalListReady) {
      return undefined;
    }
    const row = this.resourceSessionObservation()?.row;
    return row?.sessionId === sessionId ? row : undefined;
  }

  protected retireSessionObservation() {
    this.modelParentRevision = undefined;
    this.retireParentSessionObservation();
    const previous = this.sessionObservation;
    this.sessionObservation = null;
    if (this.state) {
      delete chatHistoryRequests(this.state).onSnapshotAccess;
    }
    previous?.observation?.dispose();
  }

  protected synchronizeSessionObservation(
    options: { eventSessionId?: string | null; displayedSessionId?: string | null } = {},
  ) {
    const state = this.state;
    if (state) {
      syncChatSending(state);
    }
    const sessions = this.context.sessions;
    if (!state?.connected || !state.sessionKey.trim() || parseCatalogSessionKey(state.sessionKey)) {
      this.retireSessionObservation();
      return;
    }
    const scope = sessions.captureConnectionScope();
    if (!scope) {
      this.retireSessionObservation();
      return;
    }
    const key = state.sessionKey;
    const agentId = resolveChatAgentId(state);
    const previous = this.sessionObservation;
    if (previous?.matchesPane() && previous.observation?.isCurrent()) {
      previous.retryFailedRead();
      this.synchronizeParentSessionObservation();
      return;
    }
    const previousObservationSessionId = previous?.matchesPane()
      ? previous.observation?.sessionId
      : null;
    const retainedTranscriptSessionId =
      state.chatRunId ||
      state.chatStream != null ||
      getChatSessionProjection(state).entries.some((entry) => !entry.pending)
        ? previous?.observation?.sessionId
        : null;
    this.retireSessionObservation();
    const binding: NonNullable<ChatPaneSessionObservation["sessionObservation"]> = {
      retryFailedRead: () => {
        restoreSnapshot();
        refreshRunner.retryFailedRead();
      },
      matchesPane: () =>
        this.state === state &&
        state.sessionKey === key &&
        resolveChatAgentId(state) === agentId &&
        sessions === this.context.sessions &&
        sessions.isConnectionScopeCurrent(scope),
      observation: null,
    };
    const ownsPaneScope = () => state.connected && binding.matchesPane();
    const ownsPane = () => this.sessionObservation === binding && ownsPaneScope();
    const refreshRunner = createSessionObservationRefresh(
      sessions,
      { key, agentId },
      scope.client,
      ownsPane,
      () => binding.observation,
    );
    const requests = chatHistoryRequests(state);
    const retainedSnapshot = state.currentSessionId;
    let requestedSnapshot: string | undefined;
    const restoreSnapshot = (withdrawn = false) => {
      const observation = this.resourceSessionObservation();
      const id = observation?.row?.sessionId;
      const displayed = requestedSnapshot ?? (observation?.hasObserved && retainedSnapshot);
      const changed = displayed && displayed !== id;
      const reset = changed && state.currentSessionId === displayed;
      if ((withdrawn || reset) && this.boardProviderLease) {
        this.releaseBoardProviderLease();
        queueMicrotask(() => this.refreshBoardSubscriptions());
      }
      if (changed) {
        if (reset) {
          const target = this.resolveChatReadTarget();
          if (target) {
            this.progressCards.invalidate(target);
          }
          state.currentSessionId = null;
          state.chatDisplayedLeafEntryId = undefined;
          resetChatHistoryProjection(state, agentId);
        }
        requestedSnapshot = undefined;
      }
      if (!requestedSnapshot && id && observation && this.chatSnapshotOwner(state)) {
        requestedSnapshot = id;
        this.hydrateStoredChatSnapshot(state, key, observation);
      }
    };
    requests.onSnapshotAccess = (granted) => {
      if (!ownsPane()) {
        return;
      }
      if (!granted) {
        binding.observation?.captureReconcile()(undefined);
      } else if (binding.observation?.row) {
        requestedSnapshot = undefined;
        restoreSnapshot();
      } else {
        refreshRunner.refresh();
      }
    };
    this.sessionObservation = binding;
    binding.observation = sessions.observeRow(
      { key, agentId },
      (row, notification) => {
        const displayedSessionId = state.currentSessionId;
        if (ownsPane() && (row !== null || binding.observation?.hasObserved)) {
          if (!row) {
            const load = requests.historyLoad;
            if (load.phase === "in-flight" && load.refresh) {
              requests.historyRead?.abort();
            } else {
              retireChatHistoryRead(state);
            }
          }
          const pending = state.pendingAbort;
          if (
            !row &&
            pending &&
            uiConversationMatches(state, pending.sessionKey, key, agentId, pending.agentId)
          ) {
            state.pendingAbort = null;
          }
          restoreSnapshot(!row);
          applyObservedChatSessionRow(state, row, binding.observation?.sessionId ?? null, () =>
            this.retireHeaderSessionMutations(),
          );
          this.retainChatSnapshotAdmission(binding.observation);
          this.synchronizeParentSessionObservation();
          if (state.pendingAbort) {
            void replayPendingChatAbort(state);
          }
        }
        if (
          !notification?.eventPending &&
          ownsPane() &&
          binding.observation &&
          !binding.observation.isCurrent()
        ) {
          this.synchronizeSessionObservation({ displayedSessionId });
        }
      },
      {
        withdrawOnAbsence: true,
        onInvalidate: (reason) => {
          if (ownsPane()) {
            if (reason === "runner-availability") {
              this.activeSessionResources.invalidate();
              refreshRunner.refresh();
              return;
            }
            this.activeSessionResources.reconcileObservation();
          }
        },
        onEvent: (event, result) => {
          if (!ownsPane()) {
            return;
          }
          if (result.generationRejected) {
            this.synchronizeSessionObservation();
            if (ownsPaneScope()) {
              void resumeStoredChatOutboxes(state, event);
            }
            return;
          }
          let eventResult = result;
          let predecessorSessionId = retainedTranscriptSessionId;
          const parsed = parseSessionChangedEvent(event.payload);
          const incoming = parsed?.[0];
          if (binding.observation && !binding.observation.isCurrent()) {
            const previousSessionId = binding.observation.sessionId;
            predecessorSessionId = previousSessionId;
            this.synchronizeSessionObservation({ eventSessionId: incoming?.sessionId });
            const replacement = this.sessionObservation;
            if (
              !ownsPaneScope() ||
              !replacement?.matchesPane() ||
              !replacement.observation?.isCurrent()
            ) {
              return;
            }
            if (
              !incoming?.sessionId ||
              incoming.sessionId === previousSessionId ||
              incoming.sessionId !== replacement.observation.sessionId ||
              incoming.sessionId !== replacement.observation.row?.sessionId ||
              !uiConversationMatches(
                state,
                state.sessionKey,
                incoming.key,
                incoming.agentId ?? undefined,
              )
            ) {
              void resumeStoredChatOutboxes(state, event);
              return;
            }
            eventResult = { applied: false };
          }
          const observation = this.sessionObservation?.observation;
          if (
            parsed &&
            eventResult.admittedRow?.sessionId &&
            eventResult.admittedRow.sessionId === observation?.sessionId &&
            !sessions.canonicalListReady &&
            ["label", "displayName", "derivedTitle", "titlePending"].some((field) =>
              Object.hasOwn(parsed[2], field),
            )
          ) {
            binding.confirmedTitleSessionId = observation.sessionId;
          }
          const transcriptSessionId = state.currentSessionId ?? predecessorSessionId;
          if (
            incoming?.sessionId &&
            observation?.isCurrent() &&
            incoming.sessionId === observation.sessionId &&
            incoming.sessionId === observation.row?.sessionId &&
            uiConversationMatches(
              state,
              state.sessionKey,
              incoming.key,
              incoming.agentId ?? undefined,
            ) &&
            transcriptSessionId &&
            transcriptSessionId !== incoming.sessionId &&
            (state.currentSessionId ||
              state.chatRunId ||
              state.chatStream != null ||
              getChatSessionProjection(state).entries.some((entry) => !entry.pending))
          ) {
            void this.refreshHistory({ replaceSession: true });
            void resumeStoredChatOutboxes(state, event);
            return;
          }
          if (event.event === "session.message") {
            this.clearTypingActorForSessionMessage(event.payload);
          }
          handlePageGatewayEvent(state, event, () => this.presented, eventResult);
        },
      },
    );
    if (!ownsPane()) {
      binding.observation.dispose();
    } else {
      restoreSnapshot();
      this.projectObservedSessionRow();
      const observation = binding.observation;
      const pendingAbort = state.pendingAbort;
      if (
        pendingAbort &&
        !observation.hasObserved &&
        uiConversationMatches(state, pendingAbort.sessionKey, key, agentId, pendingAbort.agentId)
      ) {
        refreshRunner.refresh();
      } else if (
        this.presented &&
        !observation.hasObserved &&
        parseAgentSessionKey(key) &&
        !isUiSelectedGlobalSessionKey(state, key)
      ) {
        const describe = async () => {
          const reply = !options.eventSessionId && pendingReconnectReply(scope.client);
          if (
            reply &&
            (!(await reply) || !ownsPane() || !observation.isCurrent() || observation.hasObserved)
          ) {
            return;
          }
          const request = sessions.describe({ key }, { client: scope.client });
          const reconcile = observation.captureReconcile(request);
          try {
            const { session } = await request;
            if (ownsPane() && (!session || !observation.hasObserved)) {
              reconcile(session ?? null, state.currentSessionId);
            }
          } catch (error) {
            if (ownsPane() && isChatHistoryDenied(error)) {
              reconcile(undefined);
            }
          }
        };
        void describe();
      }
      const transcriptSessionId =
        state.currentSessionId ?? options.displayedSessionId ?? retainedTranscriptSessionId;
      if (
        previousObservationSessionId &&
        observation?.isCurrent() &&
        observation.sessionId &&
        observation.sessionId !== options.eventSessionId &&
        observation.sessionId !== previousObservationSessionId &&
        observation.row?.sessionId === observation.sessionId &&
        transcriptSessionId &&
        transcriptSessionId !== observation.sessionId
      ) {
        void this.refreshHistory({ replaceSession: true });
      }
    }
  }

  private projectObservedSessionRow() {
    const state = this.state;
    const binding = this.sessionObservation;
    if (!state || !binding) {
      return;
    }
    if (
      binding.matchesPane() &&
      binding.observation?.hasObserved &&
      binding.observation?.isCurrent()
    ) {
      applyObservedChatSessionRow(
        state,
        binding.observation.row,
        binding.observation.sessionId,
        () => this.retireHeaderSessionMutations(),
      );
      this.synchronizeParentSessionObservation();
    }
  }

  protected override setPaneSessionKey(sessionKey: string): string | null {
    const key = super.setPaneSessionKey(sessionKey);
    this.synchronizeSessionObservation();
    return key;
  }
}
