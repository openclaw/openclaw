import {
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
  type ControlUiSessionBranch,
  type ControlUiSessionPullRequest,
  type ControlUiSessionPullRequestSnapshot,
} from "../../../../src/gateway/control-ui-contract.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import {
  pendingReconnectReply,
  pendingReconnectReplyScope,
} from "../../app/connection-bootstrap.ts";
import { ignoreOptionalImportFailure, retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { collectUnreadHiddenRunRows } from "../../components/app-sidebar-session-parent.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayAvailable } from "../../lib/gateway-availability.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import { displaySessionPullRequests } from "../../lib/session-pull-request-presentation.ts";
import {
  summarizeSessionPullRequests,
  availablePullRequests,
  existingPullRequests,
  observePullRequests,
  type SessionPullRequestSnapshotStore,
  sessionGitHubRepository,
} from "../../lib/session-pull-request-source.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { resolveSessionKey, scopedAgentParamsForSession } from "../../lib/sessions/navigation.ts";
import { parseAgentSessionKey, scopedSessionArtifactKey } from "../../lib/sessions/session-key.ts";
import { SessionUnreadPatchGuard } from "../../lib/sessions/unread.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import { getAcceptedChatHistorySession } from "./chat-history-state.ts";
import { ChatPaneCatalog } from "./chat-pane-catalog.ts";
import { retirePullRequestRefreshes } from "./chat-pull-request-refresh.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import {
  chatBranchId,
  chatPullRequestId,
  dismissChatPullRequest,
  listDismissedChatPullRequests,
} from "./components/chat-pull-requests.ts";
import { scheduleControlUiAfterPaint } from "./performance.ts";

const NO_PULL_REQUESTS: ControlUiSessionPullRequest[] = [];

export abstract class ChatPaneSession extends ChatPaneCatalog {
  readonly repository: {
    target: { store: SessionPullRequestSnapshotStore; key: string } | null;
    dismissedIds: ReadonlySet<string>;
  } = { target: null, dismissedIds: new Set() };
  private watchedPullRequestSession?: string;
  private previousRepository: ReturnType<typeof sessionGitHubRepository> = null;

  private readPullRequestSnapshot(): ControlUiSessionPullRequestSnapshot | undefined {
    const target = this.repository.target;
    return target?.store.get(target.key);
  }

  protected get sessionPullRequests(): ControlUiSessionPullRequest[] {
    return this.readPullRequestSnapshot()?.pullRequests ?? NO_PULL_REQUESTS;
  }
  protected get sessionPullRequestsBranch(): ControlUiSessionBranch | undefined {
    return this.readPullRequestSnapshot()?.branch;
  }
  protected get sessionPullRequestsStatus(): ControlUiSessionPullRequestSnapshot["status"] {
    return this.readPullRequestSnapshot()?.status ?? "ready";
  }

  sessionHydration: { resume?: () => void; detailsOnly?: true } | null = null;
  get deferredSessionHydration() {
    return this.sessionHydration?.detailsOnly ? null : this.sessionHydration;
  }
  protected get transcriptHydrationPending() {
    return this.deferredSessionHydration !== null;
  }
  private readonly hiddenRunReadRequests = new Map<
    string,
    { revision: number | null; guard: SessionUnreadPatchGuard }
  >();

  protected resetSessionReadAcknowledgements(): void {
    this.unreadPatchGuard.beginActivation(this.state?.sessionKey ?? "");
    this.hiddenRunReadRequests.clear();
  }

  protected secondarySessionReadsReady(explicit = false): boolean {
    const state = this.state;
    return Boolean(
      state?.connected &&
      isGatewayAvailable(this.context.gateway.snapshot) &&
      this.presented &&
      document.visibilityState !== "hidden" &&
      (explicit ||
        (!this.transcriptHydrationPending &&
          (parseCatalogSessionKey(state.sessionKey) ||
            this.transcriptReady ||
            getAcceptedChatHistorySession(state)))),
    );
  }

  protected subscribeSessionRepositoryContext(): void {
    const { gateway } = this.context;
    this.chatState.addCleanup(
      observePullRequests(gateway, () => {
        void this.refreshSessionPullRequests({ automatic: true });
      }),
    );
    this.chatState.addCleanup(() => {
      this.watchedPullRequestSession = undefined;
      existingPullRequests(gateway)?.unwatch(this);
    });
  }

  protected get visibleSessionPullRequests(): ControlUiSessionPullRequest[] {
    return this.sessionPullRequests.filter(
      (pullRequest) => !this.repository.dismissedIds.has(chatPullRequestId(pullRequest)),
    );
  }

  protected get visibleDetailsPullRequests() {
    return displaySessionPullRequests(this.readPullRequestSnapshot()).filter(
      (pullRequest) => !this.repository.dismissedIds.has(chatPullRequestId(pullRequest)),
    );
  }

  protected get sessionPullRequestsBranchDismissed(): boolean {
    const branch = this.sessionPullRequestsBranch;
    return branch !== undefined && this.repository.dismissedIds.has(chatBranchId(branch));
  }

  protected get showingHomeActivities() {
    return (
      this.inputRegion === "dock" && !this.subagentReader && this.context.assistantDock?.homeOpen
    );
  }

  protected readonly presentPullRequests = (open: boolean) => {
    if (open) {
      void this.refreshSessionPullRequests();
    } else if (this.watchedPullRequestSession) {
      this.watchedPullRequestSession = undefined;
      this.repository.target = null;
      this.previousRepository = null;
      existingPullRequests(this.context.gateway)?.unwatch(this);
    }
  };

  protected refreshSessionPullRequests(
    options: { refresh?: boolean; automatic?: boolean } = {},
  ): boolean | Promise<boolean> {
    if (!this.presented) {
      existingPullRequests(this.context.gateway)?.unwatch(this);
      return false;
    }
    const scope = this.captureConnectionScope();
    if (
      !scope ||
      !canCallGatewayMethod(
        scope.context.gateway.snapshot,
        SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
        "operator.read",
      )
    ) {
      if (scope) {
        existingPullRequests(scope.context.gateway)?.unwatch(this);
      }
      this.repository.target = null;
      this.previousRepository = null;
      return false;
    }
    const sessionKey = scope.state.sessionKey;
    if (!sessionKey.trim() || parseCatalogSessionKey(sessionKey)) {
      existingPullRequests(scope.context.gateway)?.unwatch(this);
      this.repository.target = null;
      this.previousRepository = null;
      return false;
    }
    const pullRequestKey = scopedSessionArtifactKey(
      sessionKey,
      scopedAgentParamsForSession(scope.state, sessionKey).agentId ??
        resolveChatAgentId(scope.state),
    );
    if (
      options.automatic &&
      !options.refresh &&
      this.watchedPullRequestSession !== pullRequestKey &&
      !this.showingHomeActivities
    ) {
      const known = existingPullRequests(scope.context.gateway)?.get(pullRequestKey);
      if (!known?.branch && !known?.pullRequests.length && !known?.taskPullRequests?.length) {
        return false;
      }
    }
    this.watchedPullRequestSession = pullRequestKey;
    const store = availablePullRequests(scope.context.gateway);
    if (!store) {
      return retryControlUiImport(() => import("../../lib/session-pull-requests.ts")).then(
        () =>
          this.watchedPullRequestSession === pullRequestKey &&
          this.isConnectionScopeCurrent(scope) &&
          sessionKey === scope.state.sessionKey &&
          this.presented &&
          this.refreshSessionPullRequests(options),
        (error: unknown) => {
          ignoreOptionalImportFailure(error);
          return false;
        },
      );
    }
    const pullRequestEpoch = scope.context.sessions.capturePullRequestEpoch(sessionKey);
    store.watch(this, [pullRequestKey], { foreground: true, automatic: true });
    const refreshAdmitted = options.refresh === true && store.refresh(pullRequestKey, options);
    const result = store.get(pullRequestKey);
    if (!this.isConnectionScopeCurrent(scope) || sessionKey !== scope.state.sessionKey) {
      return refreshAdmitted;
    }
    if (!result) {
      if (this.previousRepository) {
        scope.context.sessions.setPullRequestSummary(sessionKey, undefined, pullRequestEpoch);
      }
      this.repository.target = null;
      this.repository.dismissedIds = new Set();
      this.previousRepository = null;
      return refreshAdmitted;
    }
    const repository = sessionGitHubRepository(result);
    const repositoryChanged =
      this.previousRepository != null &&
      repository !== null &&
      (this.previousRepository.owner !== repository.owner ||
        this.previousRepository.repo !== repository.repo);
    this.previousRepository = repository;
    if (this.repository.target?.store !== store || this.repository.target.key !== pullRequestKey) {
      this.repository.target = { store, key: pullRequestKey };
    }
    const dismissed = listDismissedChatPullRequests(sessionKey);
    if (
      this.repository.dismissedIds.size !== dismissed.size ||
      [...dismissed].some((id) => !this.repository.dismissedIds.has(id))
    ) {
      this.repository.dismissedIds = dismissed;
    }
    if (
      result.discardPrevious ||
      !result.rateLimited ||
      result.pullRequests.length > 0 ||
      repositoryChanged
    ) {
      const previousSummary = scope.context.sessions.pullRequestSummary(sessionKey);
      scope.context.sessions.setPullRequestSummary(
        sessionKey,
        summarizeSessionPullRequests(result.pullRequests, previousSummary),
        pullRequestEpoch,
      );
    }
    const published =
      this.publication.binding?.result?.status === "published"
        ? this.publication.binding?.result
        : undefined;
    const publishedPullRequest = published
      ? result.pullRequests.find((pullRequest) => pullRequest.url === published.url)
      : undefined;
    if (
      result.branch &&
      published &&
      (result.branch.branch !== published.branch ||
        (publishedPullRequest &&
          publishedPullRequest.state !== "open" &&
          publishedPullRequest.state !== "draft"))
    ) {
      this.publication.binding?.reset();
    }
    return refreshAdmitted;
  }

  protected resetSessionPullRequests(): void {
    this.watchedPullRequestSession = undefined;
    if (this.state) {
      retirePullRequestRefreshes(this.state);
    }
    existingPullRequests(this.context.gateway)?.unwatch(this);
    this.repository.target = null;
    this.previousRepository = null;
    this.publication.binding?.detach();
    this.publication.binding = null;
    this.repository.dismissedIds = new Set();
  }

  protected readonly dismissSessionPullRequest = (
    pullRequest: Parameters<typeof chatPullRequestId>[0],
  ): void => {
    this.dismissSessionPullRequestId(chatPullRequestId(pullRequest));
  };

  protected readonly dismissSessionPullRequestsBranch = (branch: ControlUiSessionBranch): void => {
    this.dismissSessionPullRequestId(chatBranchId(branch));
  };

  private dismissSessionPullRequestId(id: string): void {
    const sessionKey = this.state?.sessionKey;
    if (!sessionKey) {
      return;
    }
    this.repository.dismissedIds = dismissChatPullRequest(sessionKey, id);
  }

  protected deferSessionHydrationUntilTranscript(
    sessionKey: string,
    transcriptLoad: Promise<boolean>,
  ): void {
    const state = this.state;
    if (!state) {
      return;
    }
    let hydration: NonNullable<ChatPaneSession["sessionHydration"]> = {};
    this.sessionHydration = hydration;
    const connectionGeneration = this.connectionGeneration;
    const client = state.client;
    const details = this.presentation.details;
    if (
      details &&
      (!client ||
        details.sessionKey !== sessionKey ||
        details.scope !== pendingReconnectReplyScope(client))
    ) {
      this.presentation.details = null;
    }
    const retireIfCurrent = () => {
      if (this.sessionHydration === hydration) {
        this.sessionHydration = null;
        this.presentation.details = null;
      }
    };
    const isCurrent = () =>
      this.sessionHydration === hydration &&
      this.connectionGeneration === connectionGeneration &&
      this.state === state &&
      state.connected &&
      state.client === client &&
      state.sessionKey === sessionKey;
    const scheduleHydration = (historyCommitted: boolean) => {
      if (!isCurrent()) {
        retireIfCurrent();
        return;
      }
      if (historyCommitted && !hydration.detailsOnly) {
        this.cacheSessionReactions();
      }
      if (!this.presented || document.visibilityState === "hidden") {
        hydration.resume = () => scheduleHydration(historyCommitted);
        return;
      }
      hydration.resume = undefined;
      scheduleControlUiAfterPaint(state, () => {
        if (isCurrent() && this.presented && document.visibilityState !== "hidden") {
          const reply = client && pendingReconnectReply(client);
          if (reply) {
            if (!hydration.detailsOnly) {
              hydration = { detailsOnly: true };
              this.sessionHydration = hydration;
            }
            void this.refreshSessionPullRequests({ automatic: true });
            void reply.then((resume) => {
              if (resume) {
                scheduleHydration(historyCommitted);
              } else {
                retireIfCurrent();
              }
            });
            return;
          }
          retireIfCurrent();
          this.syncSessionReactions();
          if (historyCommitted) {
            this.markSessionRead(selectedChatSessionRow(state));
          }
          if (client) {
            void this.loadHeaderPlatform(client, connectionGeneration);
          }
          void refreshChatBranches(state, { ifStale: true });
          void this.probeSessionDiscussion(sessionKey);
          void this.refreshSessionPullRequests({ automatic: true });
        } else if (isCurrent()) {
          hydration.resume = () => scheduleHydration(historyCommitted);
        } else {
          retireIfCurrent();
        }
      });
    };
    void transcriptLoad.then(scheduleHydration, () => scheduleHydration(false));
  }

  protected resumeDeferredSessionHydration(): boolean {
    const hydration = this.sessionHydration;
    if (hydration) {
      const resume = hydration.resume;
      hydration.resume = undefined;
      resume?.();
    }
    return this.transcriptHydrationPending;
  }

  protected retireDeferredSessionHydration(): void {
    this.sessionHydration = null;
    this.presentation.details = null;
  }

  protected markSessionRead(row: GatewaySessionRow | undefined) {
    const state = this.state;
    if (
      !state ||
      !row ||
      !this.secondarySessionReadsReady() ||
      (state.client && pendingReconnectReply(state.client))
    ) {
      return;
    }
    const failureAt = row.endedAt ?? row.updatedAt ?? 0;
    const unreadFailure =
      (row.status === "failed" || row.status === "timeout") &&
      (row.lastReadAt == null || failureAt > row.lastReadAt);
    const agentStatusActive = Boolean(row.agentStatus && row.agentStatus.expiresAt > Date.now());
    const unread = row.unread === true || unreadFailure || agentStatusActive;
    if (!unread) {
      this.unreadPatchGuard.shouldPatch(state.sessionKey, false, row.markedUnreadAt);
    }
    const agentId = parseAgentSessionKey(row.key)?.agentId ?? resolveChatAgentId(state);
    const access = readSessionMethodAccess(this.context.gateway.snapshot, {
      method: "sessions.patch",
      params: { key: row.key, unread: false, agentId },
      sessionScope: true,
      session: row,
    });
    if (
      !access.allowed ||
      row.sharingRole === "viewer" ||
      this.sessionParticipationTracker.resolve({
        catalog: parseCatalogSessionKey(state.sessionKey) !== null,
        listLoading: state.sessionsLoading,
        sessionKey: `${resolveChatAgentId(state) ?? ""}\0${state.sessionKey}`,
        session: row,
      })
    ) {
      return;
    }
    this.markHiddenRunsRead(row);
    if (!unread || !this.unreadPatchGuard.shouldPatch(state.sessionKey, true, row.markedUnreadAt)) {
      return;
    }
    this.acknowledgeSessionRead(row, this.unreadPatchGuard, agentId);
  }

  private acknowledgeSessionRead(
    row: GatewaySessionRow,
    guard: SessionUnreadPatchGuard,
    agentId: string | undefined,
  ) {
    const state = this.state;
    const sessionKey = state?.sessionKey;
    const settle = guard.settlePatch();
    void this.context.sessions
      .patch(
        row.key,
        { unread: false },
        { agentId, expectedMarkedUnreadAt: row.markedUnreadAt ?? null },
      )
      .then(
        (result) => {
          if (
            settle(result !== null) &&
            result !== null &&
            state &&
            this.state === state &&
            state.sessionKey === sessionKey
          ) {
            this.markSessionRead(selectedChatSessionRow(state));
          }
        },
        (error: unknown) => settle(false, error),
      );
  }

  private markHiddenRunsRead(parent: GatewaySessionRow) {
    const state = this.state;
    if (!state) {
      return;
    }
    const runs = collectUnreadHiddenRunRows(state.sessionsResult?.sessions ?? [], parent.key);
    const pending: GatewaySessionRow[] = [];
    const settlements = new Map<string, ReturnType<SessionUnreadPatchGuard["settlePatch"]>>();
    for (const run of runs) {
      const revision = run.updatedAt ?? null;
      if (run.markedUnreadAt != null || run.sharingRole === "viewer") {
        continue;
      }
      const agentId = parseAgentSessionKey(run.key)?.agentId ?? resolveChatAgentId(state);
      const access = readSessionMethodAccess(this.context.gateway.snapshot, {
        method: "sessions.patchMany",
        params: { targets: [{ key: run.key, agentId }], patch: { unread: false } },
        sessionScope: true,
        session: run,
      });
      if (!access.allowed) {
        continue;
      }
      let request = this.hiddenRunReadRequests.get(run.key);
      if (!request || request.revision !== revision) {
        request = { revision, guard: new SessionUnreadPatchGuard() };
        this.hiddenRunReadRequests.set(run.key, request);
      }
      if (request.guard.shouldPatch(run.key, true)) {
        pending.push(run);
        settlements.set(run.key, request.guard.settlePatch());
      }
    }
    if (pending.length === 0) {
      return;
    }
    const sessionKey = state.sessionKey;
    void this.context.sessions
      .acknowledgeHiddenRuns(pending, {
        agentId: resolveChatAgentId(state),
      })
      .then(
        (outcomes) => {
          let acknowledged = false;
          for (const outcome of outcomes) {
            if (settlements.get(outcome.key)?.(outcome.ok, outcome.error) && outcome.ok) {
              acknowledged = true;
            }
          }
          if (acknowledged && this.state === state && state.sessionKey === sessionKey) {
            this.markSessionRead(selectedChatSessionRow(state));
          }
        },
        (error: unknown) => {
          for (const settle of settlements.values()) {
            settle(false, error);
          }
        },
      );
  }

  protected async restoreArchivedSession(sessionKey: string, expectedSessionId: string) {
    const scope = this.captureConnectionScope();
    if (!scope || scope.state.sessionKey !== sessionKey) {
      return;
    }
    const access = readSessionMethodAccess(scope.context.gateway.snapshot, {
      method: "sessions.patch",
      params: { key: sessionKey, archived: false },
      sessionScope: true,
      session: selectedChatSessionRow(scope.state),
    });
    if (!access.allowed) {
      scope.state.setRecoverableChatError(access.reason);
      return;
    }
    const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? resolveChatAgentId(scope.state);
    let failure: unknown = null;
    try {
      const patched = await scope.sessions.patch(
        sessionKey,
        { archived: false },
        { agentId, expectedSessionId },
      );
      if (!patched) {
        failure = scope.sessions.state.error;
      }
    } catch (error) {
      failure = error;
    }
    if (failure && this.isConnectionScopeCurrent(scope) && scope.state.sessionKey === sessionKey) {
      scope.state.setRecoverableChatError(formatUiError(failure), failure);
    }
  }

  protected setPaneSessionKey(sessionKey: string): string | null {
    const state = this.state;
    if (!state) {
      return null;
    }
    const nextSessionKey = parseCatalogSessionKey(sessionKey)
      ? sessionKey
      : resolveSessionKey(sessionKey, this.context.gateway.snapshot.hello);
    if (!nextSessionKey) {
      return null;
    }
    if (!this.matchesSessionPresentation(nextSessionKey)) {
      this.forgetMobilePresentation();
    }
    state.sessionKey = nextSessionKey;
    return nextSessionKey;
  }
}
