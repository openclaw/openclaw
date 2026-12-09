import type { GatewaySessionInitialHistoryResult } from "@openclaw/gateway-client/browser";
import type { SessionApprovalEvent } from "../../../../packages/gateway-protocol/src/index.js";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  isUiSelectedGlobalSessionKey,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import type {
  ChatHistoryObservation,
  ChatHistoryResult,
  ObservedChatHistoryResult,
} from "./chat-history-snapshot.ts";
import { clearChatPendingInputs } from "./chat-pending-inputs.ts";
import { retirePullRequestRefreshes } from "./chat-pull-request-refresh.ts";
import type { ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import { readChatSessionProjectionScope, reduceChatSessionProjection } from "./history-merge.ts";
import type { ChatHistoryRunObservation } from "./run-lifecycle.ts";

export type InitialChatHistoryReceipt = {
  paramsKey: string;
  result: GatewaySessionInitialHistoryResult;
  observation: Omit<ChatHistoryObservation, "run">;
  owner: object;
  run?: ChatHistoryRunObservation;
  isCurrent: () => boolean;
};

export type ChatBranchesQueryState =
  | { readonly status: "idle" }
  | { readonly status: "loading" | "ready" }
  | { readonly status: "error"; readonly message: string };

type ChatBranchesQueryReceipt = {
  readonly isCurrent: () => boolean;
  readonly query: ChatBranchesQueryState;
};

type ChatHistoryLoadRequest = {
  sessionKey: string;
  requestAgentId: string | undefined;
  startup: boolean;
};

type ChatHistoryConnection = Pick<ChatState, "client" | "sessions" | "connectionEpoch">;

type ChatHistoryLoadState =
  | { phase: "idle" }
  | ({ phase: "pending-connection" } & ChatHistoryLoadRequest)
  | ({ phase: "pending-presentation" } & ChatHistoryLoadRequest)
  | ({
      phase: "in-flight";
      client: GatewayBrowserClient;
      connectionEpoch: number;
      key: string;
      sessions: ChatHistorySessions;
      request: Promise<ObservedChatHistoryResult | undefined>;
      promise: Promise<ObservedChatHistoryResult | undefined>;
      fullPage?: boolean;
      refresh?: {
        eventRefresh: boolean;
        terminal: boolean;
        fullPage?: boolean;
        promise: Promise<ObservedChatHistoryResult | undefined>;
        startup: boolean;
        deferBranches: boolean;
        version: number;
      };
    } & ChatHistoryLoadRequest)
  | {
      phase: "committed";
      sessions: ChatHistorySessions;
      client: GatewayBrowserClient;
      connectionEpoch: number;
      sessionKey: string;
      requestAgentId: string | undefined;
      sessionInfo: ChatHistoryResult["sessionInfo"];
      sessionId?: string | null;
    }
  | ({ phase: "failed"; message: string; retryable: boolean } & ChatHistoryLoadRequest);

type ChatHistoryPaneRequests = {
  // A failed authoritative read must not restore a prefix invalidated by a
  // cursor reset. Keep that fact only for the connection and selected session.
  windowReset?: { isCurrent: () => boolean };
  rejectedDelta?: { cursor: string; current: () => boolean };
  heldLive?: { current: () => boolean; publish: (() => void)[] };
  historyVersion: number;
  branchVersion: number;
  branchQuery: ChatBranchesQueryReceipt | undefined;
  subscriptionGeneration: number;
  pendingApprovalReplay?: { generation: number; events: Map<string, SessionApprovalEvent> };
  subscriptionReady?: Promise<boolean>;
  openingSubscription?: { isCurrent: () => boolean; admit: () => void };
  subscriptionError?: string;
  subscriptionRetry?: AbortController;
  initialHistory?: InitialChatHistoryReceipt;
  compactOpeningSessionKey?: string;
  historyRead?: AbortController;
  syncRetries: Map<
    "subscription" | "history",
    ChatHistoryConnection & { sessionKey: string; agentId?: string }
  >;
  historyLoad: ChatHistoryLoadState;
  acceptedHistory: Extract<ChatHistoryLoadState, { phase: "committed" }> | undefined;
  initialSnapshotHydration?: InitialChatSnapshotHydration;
};

export type InitialChatSnapshotHydration = {
  titlePending?: boolean;
  sessionKey: string;
  connected: boolean;
  promise: Promise<void>;
};

const chatHistoryPaneRequests = new WeakMap<object, ChatHistoryPaneRequests>();

export function chatHistoryRequests(owner: object): ChatHistoryPaneRequests {
  let requests = chatHistoryPaneRequests.get(owner);
  if (!requests) {
    requests = {
      historyVersion: 0,
      branchVersion: 0,
      branchQuery: undefined,
      subscriptionGeneration: 0,
      syncRetries: new Map(),
      historyLoad: { phase: "idle" },
      acceptedHistory: undefined,
    };
    chatHistoryPaneRequests.set(owner, requests);
  }
  return requests;
}

export function shouldRequestCompactOpening(state: ChatState, hasCompactReceipt = false): boolean {
  const requests = chatHistoryRequests(state);
  return (
    !requests.acceptedHistory &&
    !requests.windowReset?.isCurrent() &&
    (hasCompactReceipt || (!state.currentSessionId && state.chatMessages.length === 0))
  );
}

export function setChatHistoryRetrying(
  state: ChatState,
  source: "subscription" | "history",
  retrying: boolean,
): void {
  const requests = chatHistoryRequests(state);
  if (retrying) {
    requests.syncRetries.set(source, {
      client: state.client,
      sessions: state.sessions,
      connectionEpoch: state.connectionEpoch,
      sessionKey: state.sessionKey,
      agentId: resolveUiSelectedSessionAgentId(state),
    });
  } else if (!requests.syncRetries.delete(source)) {
    return;
  }
  state.historyRecoveryChanged?.();
}

function matchesHistoryConnection(
  state: ChatState,
  scope: ChatHistoryConnection,
  requireCurrentEpoch = true,
): boolean {
  return (
    state.client === scope.client &&
    state.sessions === scope.sessions &&
    (!requireCurrentEpoch || state.connectionEpoch === scope.connectionEpoch)
  );
}

export function isChatHistoryRetrying(state: ChatState): boolean {
  return (
    state.connected &&
    [...chatHistoryRequests(state).syncRetries.values()].some(
      (retry) =>
        matchesHistoryConnection(state, retry) &&
        retry.sessionKey === state.sessionKey &&
        retry.agentId === resolveUiSelectedSessionAgentId(state),
    )
  );
}

export function retireInitialChatSnapshot(state: ChatState): void {
  const requests = chatHistoryRequests(state);
  delete requests.initialSnapshotHydration;
}

export function synchronizeInitialChatSnapshotConnection(state: ChatState): void {
  const hydration = chatHistoryRequests(state).initialSnapshotHydration;
  if (!hydration) {
    return;
  }
  if (state.connected) {
    hydration.connected = true;
  } else if (hydration.connected) {
    retireInitialChatSnapshot(state);
  }
}

export function isChatHistoryLoading(load: ChatHistoryLoadState): boolean {
  return (
    load.phase === "pending-connection" ||
    load.phase === "pending-presentation" ||
    load.phase === "in-flight"
  );
}

/** Retire only transcript reads; live subscriptions and input custody keep their owners. */
export function retireChatHistoryRead(state: ChatState, resume = false): void {
  const requests = chatHistoryRequests(state);
  const read = requests.historyRead;
  const load = requests.historyLoad;
  if (!read && (resume || !isChatHistoryLoading(load))) {
    return;
  }
  delete requests.historyRead;
  requests.historyVersion += 1;
  if (!resume && isChatHistoryLoading(load)) {
    setChatHistoryLoad(state, { phase: "idle" });
    state.chatLoading = false;
  } else if (load.phase === "in-flight") {
    setChatHistoryLoad(state, {
      phase: "pending-presentation",
      sessionKey: load.sessionKey,
      requestAgentId: load.requestAgentId,
      startup: load.startup || load.refresh?.startup === true,
    });
    state.chatLoading = true;
  }
  setChatHistoryRetrying(state, "history", false);
  read?.abort();
}

/** Records the transcript load phase and reports loading edges to the pane. */
export function setChatHistoryLoad(state: ChatState, load: ChatHistoryLoadState): void {
  const requests = chatHistoryRequests(state);
  const wasLoading = isChatHistoryLoading(requests.historyLoad);
  requests.historyLoad = load;
  if (load.phase === "failed" && !getAcceptedChatHistorySession(state)) {
    state.resetChatInputHistoryNavigation?.();
  } else if (load.phase === "committed") {
    requests.acceptedHistory = load;
  }
  if (wasLoading !== isChatHistoryLoading(load)) {
    state.transcriptLoadingChanged?.();
  }
}

export function getChatHistoryLoadState(state: ChatState): ChatHistoryLoadState {
  const requests = chatHistoryRequests(state);
  const load = requests.historyLoad;
  if (load.phase === "idle") {
    return load;
  }
  const requestAgentId = isUiSelectedGlobalSessionKey(state, state.sessionKey)
    ? resolveUiSelectedSessionAgentId(state)
    : undefined;
  const current = load.sessionKey === state.sessionKey && load.requestAgentId === requestAgentId;
  if (!current) {
    // Lazy repair of a load left behind by a session switch; the switch's own
    // load reports its edge, so this stays a silent write (readers see idle).
    requests.historyLoad = { phase: "idle" };
    state.chatLoading = false;
  } else if (
    load.phase === "in-flight" &&
    (!state.connected || !matchesHistoryConnection(state, load))
  ) {
    // Reconnect can finish before stale work settles, so transfer its intent
    // before the connected transition decides whether to reissue history.
    requests.historyLoad = {
      phase: "pending-connection",
      sessionKey: load.sessionKey,
      requestAgentId: load.requestAgentId,
      startup: load.startup,
    };
    state.chatLoading = true;
  }
  return requests.historyLoad;
}

export function matchesChatHistoryTarget(
  state: ChatState,
  sessionKey: string,
  requestAgentId: string | undefined,
): boolean {
  return (
    state.sessionKey === sessionKey &&
    // A global session key routes to the selected agent.
    (!isUiSelectedGlobalSessionKey(state, sessionKey) ||
      resolveUiSelectedSessionAgentId(state) === requestAgentId)
  );
}

function getAcceptedPaneHistory(state: ChatState, requireCurrentEpoch = true) {
  const accepted = chatHistoryRequests(state).acceptedHistory;
  return accepted &&
    matchesHistoryConnection(state, accepted, requireCurrentEpoch) &&
    matchesChatHistoryTarget(state, accepted.sessionKey, accepted.requestAgentId)
    ? accepted
    : undefined;
}

export function holdReconnectPublication(state: ChatState, publish: () => void): void {
  const requests = chatHistoryRequests(state);
  const { client, sessions, connectionEpoch, sessionKey, currentSessionId } = state;
  const agentId = resolveUiSelectedSessionAgentId(state);
  const current = () =>
    state.connected &&
    state.client === client &&
    state.sessions === sessions &&
    state.connectionEpoch === connectionEpoch &&
    state.sessionKey === sessionKey &&
    state.currentSessionId === currentSessionId &&
    resolveUiSelectedSessionAgentId(state) === agentId;
  if (!requests.heldLive?.current()) requests.heldLive = { current, publish: [] };
  requests.heldLive.publish.push(publish);
}

export function hasReconnectHistoryGap(state: ChatState): boolean {
  const last = chatHistoryRequests(state).acceptedHistory;
  return Boolean(
    last &&
    state.connected &&
    last.connectionEpoch !== state.connectionEpoch &&
    matchesChatHistoryTarget(state, last.sessionKey, last.requestAgentId) &&
    last.sessionId &&
    last.sessionId === state.currentSessionId,
  );
}

/** Same-session refreshes retain the accepted transcript's identity until replacement commits. */
export function getAcceptedChatHistorySession(state: ChatState) {
  const session = state.connected ? getAcceptedPaneHistory(state)?.sessionInfo : undefined;
  return session?.sessionId && state.currentSessionId === session.sessionId ? session : undefined;
}

/** A successful read on this connection can prove a session has no row; roster absence cannot. */
export function isChatSessionProvenAbsent(
  state: ChatState,
  sessionKey = state.sessionKey,
): boolean {
  return (
    state.connected &&
    state.sessionKey === sessionKey &&
    getAcceptedPaneHistory(state)?.sessionId === null
  );
}

/** A successful scoped read can prove an ephemeral session is gone; roster absence cannot. */
export function isExpiredIncognitoSession(
  state: ChatState,
  sessionKey = state.sessionKey,
): boolean {
  const creation = state.chatSubmissions?.creation;
  return (
    isIncognitoSessionKey(sessionKey) &&
    isChatSessionProvenAbsent(state, sessionKey) &&
    !(creation?.sessionKey === sessionKey && !creation.admitted) &&
    !state.hasPendingInitialTurn?.(sessionKey)
  );
}

/** Cached identity alone cannot authorize delivery before the first authoritative history result. */
/** A background transcript read does not revoke an established send target. */
export function canSendFromAcceptedHistory(state: ChatState): boolean {
  const requests = chatHistoryRequests(state);
  const load = requests.historyLoad;
  return Boolean(
    load.phase === "in-flight" &&
    !load.startup &&
    !load.fullPage &&
    !load.refresh?.startup &&
    !load.refresh?.fullPage &&
    !requests.windowReset?.isCurrent() &&
    !requests.heldLive?.current() &&
    getAcceptedChatHistorySession(state),
  );
}

export function isInitialChatHistoryUnavailable(state: ChatState): boolean {
  // Established panes retain their existing refresh and offline queue behavior.
  if (
    state.currentSessionId &&
    getAcceptedPaneHistory(state, state.connected)?.sessionInfo?.sessionId ===
      state.currentSessionId
  ) {
    return false;
  }
  const requests = chatHistoryRequests(state);
  const load = requests.historyLoad;
  return load.phase === "idle"
    ? state.chatLoading && (!state.currentSessionId || Boolean(requests.initialSnapshotHydration))
    : load.phase !== "committed" && load.startup;
}

type ChatHistoryRequestOwnership = ReturnType<typeof beginHistoryRequest>;

export function beginHistoryRequest(
  state: ChatState,
  client: GatewayBrowserClient,
  connectionEpoch: number,
  sessionKey: string,
  agentId?: string,
) {
  return {
    version: ++chatHistoryRequests(state).historyVersion,
    sessions: state.sessions,
    client,
    connectionEpoch,
    sessionKey,
    agentId,
  };
}

export function ownsHistoryRequest(
  state: ChatState,
  ownership: ChatHistoryRequestOwnership,
): boolean {
  return (
    chatHistoryRequests(state).historyVersion === ownership.version &&
    state.connected &&
    matchesHistoryConnection(state, ownership)
  );
}

export function acceptsHistoryResult(
  state: ChatState,
  ownership: ChatHistoryRequestOwnership,
): boolean {
  return (
    ownsHistoryRequest(state, ownership) &&
    matchesChatHistoryTarget(state, ownership.sessionKey, ownership.agentId)
  );
}

export function resetChatHistoryProjection(
  state: ChatState,
  agentId?: string,
  retainedHistory: unknown[] = [],
): void {
  state.resetChatInputHistoryNavigation?.();
  retireChatHistoryRead(state);
  retireInitialChatSnapshot(state);
  retirePullRequestRefreshes(state);
  clearChatPendingInputs(state);
  const requests = chatHistoryRequests(state);
  // A destructive reset keeps the session key, so invalidate both the old
  // snapshot owner and its coalesced request before creating the next epoch.
  requests.historyVersion += 1;
  delete requests.initialHistory;
  delete requests.compactOpeningSessionKey;
  delete requests.windowReset;
  // Keep the presentation accessor installed when clearing accepted history.
  delete requests.heldLive;
  requests.acceptedHistory = undefined;
  setChatHistoryLoad(state, { phase: "idle" });
  state.chatLoading = false;
  const scope = readChatSessionProjectionScope(state, { agentId });
  // Destructive operations keep the public session key, so only an explicit
  // reducer reset can prevent old live or pending rows from crossing epochs.
  reduceChatSessionProjection(state, { type: "sessionReset" }, { scope });
  if (retainedHistory.length) {
    // A successful rewind proves its unchanged prefix. Publish it in the same
    // turn as the epoch reset so the mounted transcript never becomes empty.
    reduceChatSessionProjection(
      state,
      { type: "snapshotLoaded", messages: retainedHistory },
      { scope },
    );
  }
}

export function setChatError(
  state: { lastError?: string | null; chatError?: string | null },
  error: string | null,
) {
  const message = error === null ? null : formatUiError(error);
  state.lastError = message;
  state.chatError = message;
}

/** Read-only catalog input from the adopted transcript; never starts a history read. */
export function readChatTranscriptAttachmentSource(state: ChatState) {
  const load = getChatHistoryLoadState(state);
  const accepted = getAcceptedPaneHistory(state);
  const known = Boolean(
    accepted && (accepted.sessionInfo?.sessionId ?? accepted.sessionId) === state.currentSessionId,
  );
  return {
    sessionKey: state.sessionKey,
    sessionId: state.currentSessionId,
    connectionEpoch: state.connectionEpoch,
    messages: state.chatMessages,
    pagination: state.chatHistoryPagination,
    coverage: known ? (state.chatHistoryPagination.hasMore ? "partial" : "complete") : "unknown",
    // Refreshing an accepted window does not make its attachment coverage unknown.
    loading: !known && isChatHistoryLoading(load),
    error: load.phase === "failed" ? load.message : undefined,
  } as const;
}
