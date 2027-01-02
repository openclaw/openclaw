import type { GatewaySessionInitialHistoryResult } from "@openclaw/gateway-client/browser";
import type { SessionApprovalEvent } from "../../../../packages/gateway-protocol/src/index.js";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { classifyControlUiErrorOutcome } from "../../app/interaction-timing.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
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
import { clearChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import type { CommitOwnInputs } from "./chat-pending-inputs.types.ts";
import { retirePullRequestRefreshes } from "./chat-pull-request-refresh.ts";
import type { ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import { readChatSessionProjectionScope, reduceChatSessionProjection } from "./history-merge.ts";
import type { ChatHistoryRunObservation } from "./run-lifecycle.ts";

export type InitialChatHistoryReceipt = {
  paramsKey: string;
  commandRevision?: string;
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
  readonly scopeKey: string;
  readonly query: ChatBranchesQueryState;
};

type ChatHistoryLoadRequest = {
  sessionKey: string;
  requestAgentId: string | undefined;
  startup: boolean;
};

type ChatHistoryConnection = Pick<ChatState, "client" | "sessions" | "connectionEpoch">;

export type InterruptedHistoryTail = {
  accepted: CommittedChatHistory;
  leaf: ChatState["chatDisplayedLeafEntryId"];
  rows: object[];
  selected?: Array<() => void>;
};
export const pendingTailEntries = new WeakMap<AbortSignal, () => object[] | undefined>();
export const interruptedTailRetries = new WeakMap<AbortSignal, Array<() => void>>();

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
      idleAppendSequence?: number;
      interruptedTail?: InterruptedHistoryTail;
      request: Promise<ObservedChatHistoryResult | undefined>;
      promise: Promise<ObservedChatHistoryResult | undefined>;
      refresh?: {
        promise: Promise<ObservedChatHistoryResult | undefined>;
        completedRun?: () => string | undefined;
        startup: boolean;
        deferBranches: boolean;
        fresh: boolean;
        version: number;
      };
    } & ChatHistoryLoadRequest)
  | {
      phase: "committed";
      recoveryScope?: GatewayBrowserClient["recoveryScope"];
      resumeTail?: {
        leaf: ChatState["chatDisplayedLeafEntryId"];
        current: () => boolean;
        selected?: Array<() => void>;
      };
      sessions: ChatHistorySessions;
      client: GatewayBrowserClient;
      connectionEpoch: number;
      sessionKey: string;
      requestAgentId: string | undefined;
      sessionInfo: ChatHistoryResult["sessionInfo"];
      deltaCursor?: string;
      sessionId?: string | null;
    }
  | ({
      phase: "failed";
      message: string;
      retryable: boolean;
      resumeEntries?: boolean;
      outcome: ReturnType<typeof classifyControlUiErrorOutcome>;
    } & ChatHistoryLoadRequest);

type CommittedChatHistory = Extract<ChatHistoryLoadState, { phase: "committed" }>;

export type ChatRefreshSendTarget = {
  history: CommittedChatHistory;
  leaf: string | null | undefined;
  refreshing: boolean;
};

type ChatHistoryPaneRequests = {
  recallInvalidated?: true;
  delayedAck?: { runId: string; sessionId: string; connectionEpoch: number; readAfter: number };
  windowReset?: { isCurrent: () => boolean };
  historyVersion: number;
  branchVersion: number;
  branchQuery: ChatBranchesQueryReceipt | undefined;
  branchInterest?: string;
  branchDataScope: string | undefined;
  subscriptionGeneration: number;
  pendingApprovalReplay?: { generation: number; events: Map<string, SessionApprovalEvent> };
  subscriptionReady?: Promise<boolean>;
  resumeOutboxOnSubscription?: () => void;
  openingSubscription?: { isCurrent: () => boolean; admit: () => void };
  subscriptionError?: Pick<
    Extract<ChatHistoryLoadState, { phase: "failed" }>,
    "message" | "outcome"
  >;
  subscriptionRetry?: AbortController;
  initialHistory?: InitialChatHistoryReceipt;
  compactOpeningSessionKey?: string;
  compactOpeningMs?: number;
  historyReaders: number;
  historyRead?: AbortController;
  queueNotice?: AbortController;
  ownInputLookup?: {
    current: () => boolean;
    resume: (isCurrent: () => boolean, commit: CommitOwnInputs) => Promise<void>;
  };
  retireOlderPages?: () => void;
  syncRetries: Map<
    "subscription" | "history",
    ChatHistoryConnection & { sessionKey: string; agentId?: string }
  >;
  historyLoad: ChatHistoryLoadState;
  acceptedHistory: CommittedChatHistory | undefined;
  sendTarget?: CommittedChatHistory;
  branchChanges?: Set<{
    isCurrent: () => boolean;
    ready: Promise<boolean>;
    ownsRewind?: (id: string) => boolean;
  }>;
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
      historyReaders: 0,
      branchVersion: 0,
      branchQuery: undefined,
      branchDataScope: undefined,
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

export function acquireHistoryRead(requests: ChatHistoryPaneRequests) {
  if (!requests.historyRead || requests.historyRead.signal.aborted) {
    requests.historyRead = new AbortController();
    requests.historyReaders = 0;
  }
  const read = requests.historyRead;
  requests.historyReaders += 1;
  return {
    read,
    release: () => {
      if (requests.historyRead === read && --requests.historyReaders === 0) {
        delete requests.historyRead;
      }
    },
  };
}

export function retireChatHistoryRead(state: ChatState, resume = false): void {
  const requests = chatHistoryRequests(state);
  const read = requests.historyRead;
  const load = requests.historyLoad;
  const accepted = requests.acceptedHistory;
  if (!resume && accepted) {
    delete accepted.resumeTail;
  }
  if (!read && (resume || !isChatHistoryLoading(load))) {
    return;
  }
  delete requests.historyRead;
  delete requests.ownInputLookup;
  const view = getChatPendingInputs(state);
  if (view) {
    delete view.ownCancellationRuns;
  }
  const version = ++requests.historyVersion;
  const selected = load.phase === "failed" && load.resumeEntries;
  if (resume && read && accepted && (load === accepted || selected)) {
    accepted.resumeTail = {
      leaf: state.chatDisplayedLeafEntryId,
      selected: selected && !pendingTailEntries.has(read.signal) ? [] : undefined,
      current: () =>
        requests.historyVersion === version &&
        requests.historyLoad === load &&
        requests.acceptedHistory === accepted &&
        state.connected &&
        matchesChatSendTarget(state, accepted) &&
        !accepted.client.offlineRecoveryRetired &&
        accepted.recoveryScope === accepted.client.recoveryScope,
    };
  }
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

const isRetryableFailure = (load: ChatHistoryLoadState) =>
  load.phase === "failed" && load.retryable;

export function setChatHistoryLoad(state: ChatState, load: ChatHistoryLoadState): void {
  const requests = chatHistoryRequests(state);
  const previous = requests.historyLoad;
  if (requests.queueNotice && !isChatHistoryLoading(load)) {
    requests.queueNotice.abort();
    delete requests.queueNotice;
  }
  requests.historyLoad = load;
  if (load.phase === "failed" && !ownsChatInputHistory(state)) {
    state.resetChatInputHistoryNavigation?.();
  } else if (load.phase === "committed") {
    delete requests.recallInvalidated;
    load.recoveryScope = load.client.recoveryScope;
    requests.acceptedHistory = load;
    const target = requests.sendTarget;
    if (!target || target.sessionId !== load.sessionId || !matchesChatSendTarget(state, target)) {
      requests.sendTarget = load;
    }
  }
  if (
    isChatHistoryLoading(previous) !== isChatHistoryLoading(load) ||
    (isRetryableFailure(load) && !isRetryableFailure(previous))
  ) {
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
    setChatHistoryLoad(state, { phase: "idle" });
    state.chatLoading = false;
  } else if (
    load.phase === "in-flight" &&
    (!state.connected || !matchesHistoryConnection(state, load))
  ) {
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

export function ownsChatInputHistory(state: ChatState): boolean {
  return Boolean(
    state.currentSessionId &&
    getAcceptedPaneHistory(state, false)?.sessionId === state.currentSessionId,
  );
}

export function invalidateChatInputHistory(state: ChatState, replaceTranscript = true) {
  chatHistoryRequests(state).recallInvalidated = true;
  if (replaceTranscript) {
    delete state.chatLocalInputHistoryBySession?.[state.sessionKey];
  }
  state.resetChatInputHistoryNavigation?.();
}

export function canRecallChatInput(state: ChatState, phase: "start" | "continue"): boolean {
  const requests = chatHistoryRequests(state);
  return (
    !requests.recallInvalidated &&
    !requests.windowReset?.isCurrent() &&
    !pendingChatBranchChange(state) &&
    (phase === "continue" || !state.chatLoading || Boolean(getAcceptedChatHistorySessionId(state)))
  );
}

export function getAcceptedChatHistorySessionId(state: ChatState) {
  const sessionId = state.connected ? getAcceptedPaneHistory(state)?.sessionId : undefined;
  return sessionId && sessionId === state.currentSessionId ? sessionId : undefined;
}

export function matchesChatSendTarget(state: ChatState, target: CommittedChatHistory) {
  return (
    target.sessionId === state.currentSessionId &&
    matchesHistoryConnection(state, target) &&
    matchesChatHistoryTarget(state, target.sessionKey, target.requestAgentId)
  );
}

function displayedSendLeaf(state: ChatState) {
  if (state.chatDisplayedLeafEntryId) {
    return state.chatDisplayedLeafEntryId;
  }
  return state.chatMessages.length ||
    state.chatHistoryPagination?.hasMore ||
    state.chatHistoryPagination?.totalMessages
    ? undefined
    : null;
}

export function pendingChatBranchChange(state: ChatState, entryId?: string) {
  const changes = chatHistoryRequests(state).branchChanges;
  if (changes) {
    for (const change of changes) {
      if (change.isCurrent() && (entryId === undefined || change.ownsRewind?.(entryId))) {
        return change.ready;
      }
    }
  }
  return undefined;
}

export function getChatRefreshSendTarget(state: ChatState): ChatRefreshSendTarget | undefined {
  if (!state.connected) {
    return undefined;
  }
  const load = getChatHistoryLoadState(state);
  const established = load.phase === "committed" && !state.chatLoading;
  if (!established && (load.phase !== "in-flight" || load.startup)) {
    return undefined;
  }
  const accepted = getAcceptedPaneHistory(state);
  const history = chatHistoryRequests(state).sendTarget;
  if (!accepted?.sessionId || accepted.sessionId !== state.currentSessionId) {
    return undefined;
  }
  const pending = getChatPendingInputs(state);
  const leaf = displayedSendLeaf(state);
  if (
    !history ||
    leaf === undefined ||
    (accepted.sessionInfo?.activeLeafEntryId ?? null) !== leaf ||
    pending?.page.total ||
    pending?.queuedCount
  ) {
    return state.chatLoading ? { history: accepted, leaf: undefined, refreshing: true } : undefined;
  }
  return {
    history,
    leaf,
    refreshing: state.chatLoading || Boolean(pendingChatBranchChange(state)),
  };
}

export function resolveChatRefreshSendLeaf(state: ChatState, target?: ChatRefreshSendTarget) {
  if (!target || !state.connected || !matchesChatSendTarget(state, target.history)) {
    return undefined;
  }
  const history = chatHistoryRequests(state).sendTarget;
  if (!history) {
    return undefined;
  }
  if (state.chatLoading && getChatRefreshSendTarget(state)?.leaf === undefined) {
    return undefined;
  }
  return target.leaf == null || (target.refreshing && history !== target.history)
    ? displayedSendLeaf(state)
    : target.leaf;
}

export function getAcceptedChatHistorySession(state: ChatState) {
  const session = state.connected ? getAcceptedPaneHistory(state)?.sessionInfo : undefined;
  return session?.sessionId && state.currentSessionId === session.sessionId ? session : undefined;
}

export function getAcceptedChatRetryTarget(host: ChatState) {
  const session = getAcceptedChatHistorySession(host);
  if (
    !session &&
    (host.currentSessionId || host.chatMessages.length || !isChatSessionProvenAbsent(host))
  ) {
    return undefined;
  }
  return {
    sessionId: session?.sessionId,
    retryLifecycleRevision: session?.lifecycleRevision ?? null,
  };
}

export function reviewedChatRetryMatches(
  host: ChatState,
  item: Pick<ChatQueueItem, "sessionId" | "retryLifecycleRevision">,
): boolean {
  const current = getAcceptedChatRetryTarget(host);
  return (
    current !== undefined &&
    current.sessionId === item.sessionId &&
    current.retryLifecycleRevision === item.retryLifecycleRevision &&
    getChatHistoryLoadState(host).phase !== "failed"
  );
}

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

export function isInitialChatHistoryUnavailable(state: ChatState): boolean {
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
  invalidateChatInputHistory(state);
  retireChatHistoryRead(state);
  retireInitialChatSnapshot(state);
  retirePullRequestRefreshes(state);
  clearChatPendingInputs(state);
  const requests = chatHistoryRequests(state);
  requests.historyVersion += 1;
  delete requests.delayedAck;
  delete requests.initialHistory;
  delete requests.compactOpeningSessionKey;
  delete requests.compactOpeningMs;
  delete requests.windowReset;
  delete requests.sendTarget;
  requests.acceptedHistory = undefined;
  requests.retireOlderPages?.();
  state.chatHistoryPagination = { hasMore: false };
  setChatHistoryLoad(state, { phase: "idle" });
  state.chatLoading = false;
  const scope = readChatSessionProjectionScope(state, { agentId });
  reduceChatSessionProjection(state, { type: "sessionReset" }, { scope });
  if (retainedHistory.length) {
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
    loading: !known && isChatHistoryLoading(load),
    error: load.phase === "failed" ? load.message : undefined,
  } as const;
}
