import {
  GatewayProtocolRequestTimeoutError,
  readSessionMessageIdentity,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import {
  claimControlUiAppOpen,
  claimControlUiSessionSwitch,
  classifyControlUiErrorOutcome,
} from "../../app/interaction-timing.ts";
import {
  isVisibleChatHistoryMessage,
  visibleChatHistoryMessages,
} from "../../lib/chat/message-visibility.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import {
  assistantMessageCanOwnTurnActions,
  hasTerminalRunOutcome,
} from "./chat-assistant-reply.ts";
import type { prepareHistoryStream as prepareLiveHistoryStream } from "./chat-history-live-stream.ts";
import {
  type ChatHistoryRecovery,
  captureChatHistoryRun,
  chatHistoryRequestParams,
  requestSharedHistory,
} from "./chat-history-request.ts";
import {
  formatChatHistoryLoadError,
  isChatHistoryDenied,
  isRetryableChatReadError,
} from "./chat-history-retry.ts";
import {
  type ChatHistoryDeltaResult,
  type ChatHistoryResult,
  type ObservedChatHistoryResponse,
  type ObservedChatHistoryResult,
  isHistoryCursor,
  resolveChatHistoryPagination,
  historySessionId,
  commitCurrentChatHistorySnapshot,
} from "./chat-history-snapshot.ts";
import {
  beginHistoryRequest,
  chatHistoryRequests,
  ownsChatInputHistory,
  ownsHistoryRequest,
  acceptsHistoryResult,
  resetChatHistoryProjection,
  retireInitialChatSnapshot,
  setChatHistoryLoad,
  setChatHistoryRetrying,
  shouldRequestCompactOpening,
} from "./chat-history-state.ts";
import {
  materializeVisibleAssistantStreamMessages,
  historyStreamVisibility,
  readRunProjections,
  applyHistoryRun,
} from "./chat-history-stream.ts";
import {
  applyChatPendingInputs,
  getChatPendingInputs,
  loadOwnCancelledInputs,
  mayRestoreOwnCancelledInputs,
  readChatInputRunIds,
  requestPendingInputPage,
} from "./chat-pending-inputs.ts";
import { isContextCompactionMessage } from "./chat-progress.ts";
import { observeReconnectHistoryIdentity } from "./chat-reconnect-reply.ts";
import { isChatRunRecoveryStatus, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatHistoryHost, ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import {
  getChatSessionProjection,
  readChatSessionProjectionScope,
  reduceChatSessionProjection,
  publishChatSessionProjection,
  publishChatSessionProjectionMessages,
} from "./history-merge.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import { readChatHistoryCursor, readChatHistoryState } from "./session-message-cache.ts";
import { retainPersistedStreamPrefix } from "./stream-causal-boundary.ts";
import {
  historyReplacedVisibleStream,
  visibleAssistantStreamParts,
  visibleCurrentAssistantStreamTail,
} from "./stream-reconciliation.ts";
import {
  prunePersistedAssistantStreamSegments,
  prunePersistedToolStreamMessages,
  reconcileNativeToolPreambles,
} from "./stream-segment-pruning.ts";
import {
  isLiveTerminalForRun,
  reconcileAuthoritativeTerminalHistory,
} from "./terminal-message-identity.ts";
import { persistedCurrentToolStreamIds } from "./tool-stream-identity.ts";
import { resetToolStream } from "./tool-stream-state.ts";

type RejectedCursor = {
  client: NonNullable<ChatState["client"]>;
  connectionEpoch: number;
  projection: ReturnType<typeof getChatSessionProjection>;
  failure?: Extract<ReturnType<typeof chatHistoryRequests>["historyLoad"], { phase: "failed" }>;
};
const rejectedCursors = new WeakMap<NonNullable<ChatState["chatHistoryCursor"]>, RejectedCursor>();

function hasCompletedReply(messages: unknown[] | undefined, runId: string, delta = false): boolean {
  const unwrap = (entry: unknown) => (delta ? asOptionalRecord(entry)?.message : entry);
  const message = unwrap(messages?.findLast((entry) => !isContextCompactionMessage(unwrap(entry))));
  const identity = readSessionMessageIdentity(message);
  return (
    identity?.role === "assistant" &&
    !identity.isImported &&
    (identity.runId === runId || isLiveTerminalForRun(message, runId)) &&
    hasTerminalRunOutcome(message, runId) &&
    assistantMessageCanOwnTurnActions(message)
  );
}

function confirmsCompletedTurn(
  result: ChatHistoryResult | ChatHistoryDeltaResult,
  sessionId: string,
  runId: string,
): boolean {
  if (
    historySessionId(result) !== sessionId ||
    result.inFlightRun ||
    result.sessionInfo?.hasActiveRun ||
    result.sessionInfo?.status !== "done"
  ) {
    return false;
  }
  const last = result.sessionInfo.lastRunId;
  return last ? last === runId : hasCompletedReply(result.messages, runId, isHistoryCursor(result));
}

function captureInputs(state: ChatHistoryHost) {
  const view = getChatPendingInputs(state);
  const owned = () => view === getChatPendingInputs(state);
  const snapshot = () => {
    const queued = view?.queuedInputs;
    const page = view?.page;
    return () => owned() && view?.queuedInputs === queued && view?.page === page;
  };
  let issued: ReturnType<typeof snapshot> | undefined;
  return {
    current: snapshot(),
    issue: () => {
      issued = snapshot();
    },
    partial: (result: ChatHistoryResult | ChatHistoryDeltaResult, ids: string[]) => {
      const receipts = owned()
        ? result.inputReceipts?.filter(
            (input) => input.state === "consumed" && ids.includes(input.runId),
          )
        : undefined;
      return {
        receipts,
        apply(refreshSelected = false) {
          if (!owned() || view?.ownOnly) {
            return;
          }
          const page = issued?.() ? result.pendingInputs : undefined;
          const items = page?.items.filter((input) => input.queued);
          if (refreshSelected && view?.before !== undefined) {
            void requestPendingInputPage(state, view.before, "refresh");
          }
          applyChatPendingInputs(state, page && items?.length ? { ...page, items } : undefined, {
            receipts,
            merge: true,
          });
        },
      };
    },
  };
}

export type RecoveredChatHistory = {
  response: ObservedChatHistoryResponse;
  inputRunIds: string[];
  inputSnapshot?: ReturnType<typeof captureInputs>;
  turn?: ReturnType<typeof captureChatHistoryRun>;
  beforeReset?: ReturnType<typeof getChatSessionProjection>;
  beforeCursorRead?: ReturnType<typeof getChatSessionProjection>;
};

export async function hydrateChatHistory(
  state: ChatHistoryHost,
  client: NonNullable<ChatState["client"]>,
  connectionEpoch: number,
  sessions: ChatHistorySessions,
  sessionKey: string,
  requestAgentId: string | undefined,
  method: "chat.history" | "chat.startup",
  requestedRunIds: string[],
  historyKey: (
    cursor: string | undefined,
    history: ReturnType<typeof readChatHistoryState>,
    runIds: string[],
  ) => string,
  fresh: boolean,
  recover: (history: RecoveredChatHistory) => void,
  recovered?: RecoveredChatHistory,
): Promise<ObservedChatHistoryResult | undefined> {
  const requests = chatHistoryRequests(state);
  const startup = method === "chat.startup";
  const retry = requests.historyLoad.phase === "failed" ? requests.historyLoad : undefined;
  requests.historyRead?.abort();
  const read = new AbortController();
  requests.historyRead = read;
  const ownership = beginHistoryRequest(state, client, connectionEpoch, sessionKey, requestAgentId);
  const switchTiming = claimControlUiSessionSwitch() ?? claimControlUiAppOpen();
  const recoveryScope = client.recoveryScope;
  let inputRunIds = requestedRunIds;
  let inputSnapshot = recovered?.inputSnapshot ?? captureInputs(state);
  const isCurrent = () =>
    !read.signal.aborted &&
    (!recoveryScope ||
      (!client.offlineRecoveryRetired && client.recoveryScope === recoveryScope)) &&
    acceptsHistoryResult(state, ownership);
  const readRuns = () => readRunProjections(state, sessionKey, requestAgentId);
  const previousRunProjections = readRuns();
  const previousRunId = state.chatRunId;
  const currentTurn = !startup ? captureChatHistoryRun(state, isCurrent) : undefined;
  const turn =
    currentTurn?.runId === recovered?.turn?.runId &&
    currentTurn?.sessionId === recovered?.turn?.sessionId
      ? currentTurn
      : (recovered?.turn ?? currentTurn);
  const terminalGeneration = (state.chatRunLifecycleGeneration ?? 0) + (previousRunId ? 1 : 0);
  const endedHere = () =>
    !state.chatRunId &&
    state.currentSessionId === turn?.sessionId &&
    (state.chatRunLifecycleGeneration ?? 0) === terminalGeneration;
  const settled = () =>
    turn &&
    endedHere() &&
    readRuns()[turn.runId]?.status === "completed" &&
    hasCompletedReply(state.chatMessages, turn.runId);
  const originalLeaf = state.chatDisplayedLeafEntryId;
  const originalCursor = state.chatHistoryCursor;
  const ownsTurn = () =>
    turn &&
    state.chatDisplayedLeafEntryId === originalLeaf &&
    state.chatHistoryCursor === originalCursor &&
    (turn.isCurrent() || (isCurrent() && endedHere()));
  let recovery: ChatHistoryRecovery | undefined;
  let rejection: RejectedCursor | undefined;
  let beforeReset = recovered?.beforeReset;
  let beforeCursorRead = recovered?.beforeCursorRead;
  let recovering = false;
  const release = () => {
    if (requests.historyRead === read) {
      delete requests.historyRead;
    }
  };
  if (
    (requests.acceptedHistory && !ownsChatInputHistory(state)) ||
    requests.windowReset?.isCurrent()
  ) {
    state.resetChatInputHistoryNavigation?.();
  }
  state.chatLoading = true;
  const matchesOpeningReceipt = (compactOpening: boolean) => {
    const receipt = requests.initialHistory;
    return (
      startup &&
      receipt?.isCurrent() &&
      receipt.paramsKey ===
        JSON.stringify(
          chatHistoryRequestParams(
            method,
            sessionKey,
            requestAgentId,
            undefined,
            inputRunIds,
            undefined,
            compactOpening,
          ),
        )
    );
  };
  const request = async (cursor?: string, compactOpening = false) => {
    const requestedCursor = matchesOpeningReceipt(compactOpening) ? undefined : cursor;
    const initialHistory = requests.initialHistory;
    delete requests.initialHistory;
    const historyState = readChatHistoryState(state, requestedCursor);
    const key = historyKey(requestedCursor, historyState, inputRunIds);
    const load = requests.historyLoad;
    if (load.phase === "in-flight") {
      load.key = key;
    }
    const response = await requestSharedHistory(
      sessions,
      client,
      key,
      method,
      sessionKey,
      requestAgentId,
      state,
      {
        isCurrent,
        signal: read.signal,
        captureRun: (pending) => {
          inputSnapshot.issue();
          recovery = pending && ownsTurn() ? pending : undefined;
          return pending ? recovery && turn : captureChatHistoryRun(state, isCurrent);
        },
        onRetry: () => {
          if (isCurrent()) {
            setChatHistoryRetrying(state, "history", true);
          }
        },
      },
      requestedCursor,
      inputRunIds,
      historyState,
      initialHistory,
      compactOpening,
      fresh,
    );
    recovery = undefined;
    return response;
  };
  try {
    const openingStartedAt = performance.now();
    let admission = requests.subscriptionReady;
    while (admission) {
      const ready = await racePromiseWithAbortSignal(
        admission,
        read.signal,
        (signal) => signal.reason,
      );
      if (!isCurrent()) {
        return undefined;
      }
      if (admission === requests.subscriptionReady) {
        if (!ready) {
          if (mayRestoreOwnCancelledInputs(state)) {
            await loadOwnCancelledInputs(state, isCurrent);
          }
          if (!isCurrent()) {
            return undefined;
          }
          if (requests.subscriptionError) {
            setChatHistoryLoad(state, {
              phase: "failed",
              sessionKey,
              requestAgentId,
              startup,
              message: requests.subscriptionError,
              retryable: requests.historyLoad.phase === "failed" && requests.historyLoad.retryable,
            });
            switchTiming?.finish("error");
          }
          return undefined;
        }
        break;
      }
      admission = requests.subscriptionReady;
    }
    if (!isCurrent()) {
      return undefined;
    }
    if (startup && !inputRunIds.length && requests.initialHistory?.isCurrent()) {
      inputRunIds = readChatInputRunIds(state);
    }
    let cursor = readChatHistoryCursor(state);
    const receipt = state.chatHistoryCursor;
    const prior = receipt && rejectedCursors.get(receipt);
    if (prior?.client === client && prior.connectionEpoch === connectionEpoch) {
      rejection = prior;
      if (retry && prior.failure === retry) {
        beforeReset ??= prior.projection;
        cursor = undefined;
      }
    }
    if (cursor !== undefined) {
      beforeCursorRead ??= rejection?.projection ?? getChatSessionProjection(state);
    }
    const compactReceipt = matchesOpeningReceipt(true);
    const compactOpening = shouldRequestCompactOpening(state, compactReceipt);
    let compactPageRequested = compactOpening && (cursor === undefined || compactReceipt);
    let response = await (recovered
      ? Promise.resolve({
          ...recovered.response,
          observation: { ...recovered.response.observation, run: currentTurn },
        })
      : request(cursor, compactOpening));
    const openingMs = performance.now() - openingStartedAt;
    if (!isCurrent()) {
      return undefined;
    }
    if (
      compactPageRequested &&
      cursor !== undefined &&
      state.chatMessages.length &&
      !isHistoryCursor(response)
    ) {
      const { compactOpeningOverlapsSavedHistory } = await import("./chat-history-held-gap.ts");
      if (!isCurrent()) {
        return undefined;
      }
      if (!compactOpeningOverlapsSavedHistory(state, response)) {
        compactPageRequested = false;
        inputSnapshot = captureInputs(state);
        response = await request(cursor);
        if (!isCurrent()) {
          return undefined;
        }
      }
    }
    if (isHistoryCursor(response) && response.kind === "reset") {
      delete requests.sendTarget;
      beforeReset = rejection?.projection ?? beforeCursorRead;
      if (!rejection && receipt && beforeReset) {
        rejection = { client, connectionEpoch, projection: beforeReset };
        rejectedCursors.set(receipt, rejection);
      }
      inputSnapshot = captureInputs(state);
      response = await request();
      if (!isCurrent()) {
        return undefined;
      }
    }
    if (isHistoryCursor(response) && response.kind === "reset") {
      throw new Error("chat history page request returned a cursor reset");
    }
    const runResponse = response;
    const run = runResponse.inFlightRun;
    const physical = historySessionId(runResponse);
    if (
      run ||
      (runResponse.sessionInfo && isSessionRunStateActive(runResponse.sessionInfo)) ||
      (physical !== state.currentSessionId &&
        (physical !== null || !isHistoryCursor(runResponse))) ||
      (!state.chatDisplayedLeafEntryId &&
        (runResponse.sessionInfo?.activeLeafEntryId || runResponse.messages?.length)) ||
      runResponse.pendingInputs?.total ||
      runResponse.pendingInputs?.queuedCount ||
      (!isHistoryCursor(runResponse) && runResponse.windowReset)
    ) {
      delete requests.sendTarget;
    }
    let applyStream: ReturnType<typeof prepareLiveHistoryStream> | undefined;
    if (run) {
      const { prepareHistoryStream } =
        run.events?.length === 0
          ? await import("./chat-history-live-stream.ts")
          : await import("./chat-history-progress.ts");
      applyStream = await prepareHistoryStream(run, runResponse.messages);
    }
    const {
      fillHeldHistoryGap,
      reconcileHistoryTail,
      resetHistoryVisibility,
    }: Partial<typeof import("./chat-history-held-gap.ts")> =
      !isHistoryCursor(response) && state.currentSessionId
        ? await import("./chat-history-held-gap.ts")
        : {};
    if (!isCurrent()) {
      return undefined;
    }
    if (
      beforeReset &&
      !isHistoryCursor(response) &&
      !requests.windowReset?.isCurrent() &&
      fillHeldHistoryGap
    ) {
      response = await fillHeldHistoryGap(
        state,
        client,
        sessionKey,
        requestAgentId,
        response,
        isCurrent,
        read.signal,
      );
      if (!isCurrent()) {
        return undefined;
      }
    }
    const nextSessionId = historySessionId(response);
    if (
      !nextSessionId ||
      nextSessionId !== state.chatInputRecall?.sessionId ||
      (!isHistoryCursor(response) && response.windowReset)
    ) {
      state.resetChatInputHistoryNavigation?.();
    }
    retireInitialChatSnapshot(state);
    const previousMessages = state.chatMessages;
    const previousPagination = state.chatHistoryPagination;
    const previousSessionId = state.currentSessionId ?? null;
    const partial =
      previousSessionId === nextSessionId && !inputSnapshot.current()
        ? inputSnapshot.partial(response, inputRunIds)
        : undefined;
    if (partial) {
      response = {
        ...response,
        pendingInputs: undefined,
        inputReceipts: partial.receipts,
        stateRevision: response.stateRevision && {
          ...response.stateRevision,
          pendingInputs: undefined,
        },
      };
    }
    const previousDisplayedLeafEntryId = state.chatDisplayedLeafEntryId;
    const previousHistoryState = readChatHistoryState(state, readChatHistoryCursor(state));
    const historyState = response.stateRevision
      ? {
          stateRevision: {
            ...response.stateRevision,
            commands: response.metadata
              ? response.stateRevision.commands
              : previousHistoryState?.stateRevision.commands,
          },
          commands: response.metadata ? response.metadata.commands : previousHistoryState?.commands,
          pendingInputs: response.pendingInputs,
          sessionInfo: response.sessionInfo,
        }
      : null;
    const runProjectionsBeforeApply = readRuns();
    const applyRun = (
      currentRunProjections: typeof runProjectionsBeforeApply,
      resetStream: boolean,
      observedRunActivity?: boolean,
    ) =>
      applyHistoryRun(
        state,
        runResponse,
        [previousRunProjections, runProjectionsBeforeApply, currentRunProjections],
        resetStream,
        applyStream,
        observedRunActivity,
      );
    const commitSnapshot = () =>
      commitCurrentChatHistorySnapshot(
        state,
        response.deltaCursor ?? null,
        response.sessionInfo,
        historyState,
      );
    const applySessionIdentity = (
      sessionId: string | null,
      projection: ReturnType<typeof getChatSessionProjection>,
    ) => {
      if (previousSessionId && previousSessionId !== sessionId) {
        delete state.chatLocalInputHistoryBySession?.[sessionKey];
      }
      if (sessionId) {
        const row = response.sessionInfo;
        observeReconnectHistoryIdentity(
          state,
          sessionId,
          response.inFlightRun?.runId ?? row?.activeRunIds?.[0] ?? row?.lastRunId,
          (runId) =>
            row?.activeRunIds?.includes(runId) ||
            response.inputReceipts?.some((inputReceipt) => inputReceipt.runId === runId) ||
            response.pendingInputs?.items.some((input) => input.runId === runId) ||
            projection.entries.some(
              ({ identity, pending, message }) =>
                !pending &&
                identity?.role === "assistant" &&
                identity.runId === runId &&
                !identity.isImported &&
                (identity.id !== null || identity.sequence !== null) &&
                hasTerminalRunOutcome(message, runId),
            ),
        );
      }
      state.currentSessionId = sessionId;
    };
    const applyInputs = () => {
      state.chatQueueModeOverride = response.sessionInfo?.queueMode;
      state.chatEffectiveQueueMode = response.sessionInfo?.effectiveQueueMode;
      if (partial) {
        return partial.apply(!recovered);
      }
      applyChatPendingInputs(state, response.pendingInputs, {
        queriedRunIds: inputRunIds,
        receipts:
          !previousSessionId || previousSessionId === state.currentSessionId
            ? response.inputReceipts
            : undefined,
      });
    };
    if (previousSessionId && nextSessionId && previousSessionId !== nextSessionId) {
      const retained = state.toolStreamOrder.filter(
        (id) => state.toolStreamById.get(id)?.retainedAfterSend,
      );
      prunePersistedToolStreamMessages(state, new Set(retained));
    }
    if (isHistoryCursor(response)) {
      if (!response.sessionInfo) {
        throw new Error("chat history delta omitted uncached session metadata");
      }
      const runActive = isSessionRunStateActive(response.sessionInfo);
      for (const payload of response.messages) {
        applySessionMessagePayload(state, payload, runActive, { kind: "history-delta" });
      }
      const historyProjection = getChatSessionProjection(state);
      if (Object.hasOwn(response.sessionInfo, "activeLeafEntryId")) {
        state.chatDisplayedLeafEntryId = response.sessionInfo.activeLeafEntryId?.trim() || null;
      }
      applySessionIdentity(
        response.sessionInfo.sessionId?.trim() || previousSessionId,
        historyProjection,
      );
      publishChatSessionProjection(state, {
        ...historyProjection,
        scope: { ...historyProjection.scope, ...readChatSessionProjectionScope(state) },
      });
      applyInputs();
      applyRun(historyProjection.runs, !state.chatRunId || state.chatRunId === previousRunId);
      commitSnapshot();
      switchTiming?.finish("ok");
      return {
        messages: state.chatMessages,
        deltaCursor: response.deltaCursor,
        pendingInputs: response.pendingInputs,
        inputReceipts: response.inputReceipts,
        sessionInfo: response.sessionInfo,
        ...(response.inFlightRun ? { inFlightRun: response.inFlightRun } : {}),
        ...(response.metadata ? { metadata: response.metadata } : {}),
        observation: response.observation,
      };
    }
    const res = response;
    requests.compactOpeningSessionKey =
      compactPageRequested && !requests.acceptedHistory && previousMessages.length === 0
        ? sessionKey
        : undefined;
    requests.compactOpeningMs = requests.compactOpeningSessionKey ? openingMs : undefined;
    const messages = Array.isArray(res.messages) ? res.messages : [];
    const nextPagination = resolveChatHistoryPagination(res);
    const visibleMessages = visibleChatHistoryMessages(messages);
    const previousTerminalMessages = reconcileAuthoritativeTerminalHistory({
      host: state,
      previousMessages,
      sessionKey,
      visibleMessages,
    });
    const hasActiveLeafEntryId = Object.hasOwn(res.sessionInfo ?? {}, "activeLeafEntryId");
    const nextDisplayedLeafEntryId = hasActiveLeafEntryId
      ? res.sessionInfo?.activeLeafEntryId?.trim() || null
      : (previousDisplayedLeafEntryId ?? null);
    const retainsTranscriptIdentity =
      !requests.windowReset?.isCurrent() &&
      res.windowReset !== true &&
      (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId);
    const reconciledHistory =
      retainsTranscriptIdentity && reconcileHistoryTail
        ? reconcileHistoryTail({
            sameLeaf:
              previousDisplayedLeafEntryId === undefined ||
              previousDisplayedLeafEntryId === nextDisplayedLeafEntryId,
            nextMessages: visibleMessages,
            nextPagination,
            nextSessionId,
            previousMessages: previousTerminalMessages,
            previousPagination,
            previousSessionId,
          })
        : null;
    const authoritativeMessages = reconciledHistory?.messages ?? visibleMessages;
    const scope = readChatSessionProjectionScope(state, {
      sessionKey,
      agentId: requestAgentId,
      sessionId: nextSessionId,
      ...(hasActiveLeafEntryId ? { activeLeafEntryId: nextDisplayedLeafEntryId } : {}),
    });
    state.chatSubmissions?.observeInitialSession(sessionKey, client, nextSessionId);
    const historyProjection = reduceChatSessionProjection(
      state,
      {
        type: "snapshotLoaded",
        messages: authoritativeMessages,
        options: {
          shouldIncludeMessage:
            beforeReset && resetHistoryVisibility && (res.windowReset || !nextPagination.hasMore)
              ? resetHistoryVisibility(state, beforeReset, res, authoritativeMessages)
              : isVisibleChatHistoryMessage,
        },
      },
      {
        scope,
        runActive:
          res.sessionInfo &&
          (typeof res.sessionInfo.hasActiveRun === "boolean" ||
            res.sessionInfo.status !== undefined)
            ? isSessionRunStateActive(res.sessionInfo)
            : undefined,
      },
    );
    if (hasActiveLeafEntryId) {
      state.chatDisplayedLeafEntryId = nextDisplayedLeafEntryId;
    }
    if (!reconciledHistory?.retainedBoundary) {
      requests.retireOlderPages?.();
    }
    state.chatHistoryPagination = reconciledHistory?.pagination ?? nextPagination;
    delete requests.windowReset;
    applySessionIdentity(nextSessionId, historyProjection);
    applyInputs();
    commitSnapshot();
    if (
      state.reconnectResumeSessionId &&
      state.reconnectResumeSessionId !== state.currentSessionId
    ) {
      state.reconnectResumeSessionId = null;
    }
    state.chatVerboseLevel = res.verboseLevel ?? null;
    const observedRunActivity = Boolean(
      res.inFlightRun && state.knownAgentRunIds?.has(res.inFlightRun.runId),
    );
    const resetStream = !state.chatRunId || state.chatRunId === previousRunId;
    if (resetStream) {
      const streamReconciliation = historyStreamVisibility(
        state,
        state.chatRunId ? true : undefined,
      );
      const pruneKeyed = () => {
        for (const message of state.chatMessages) {
          prunePersistedAssistantStreamSegments(state, message);
        }
      };
      const publishStream = (
        opts?: Parameters<typeof materializeVisibleAssistantStreamMessages>[2],
      ) =>
        publishChatSessionProjectionMessages(
          state,
          materializeVisibleAssistantStreamMessages(state.chatMessages, state, opts),
        );
      pruneKeyed();
      if (retainsTranscriptIdentity && state.chatRunId) {
        reconcileNativeToolPreambles(state, state.chatRunId);
      }
      const parts = visibleAssistantStreamParts(state, streamReconciliation);
      const historyReplacedStream =
        !res.inFlightRun &&
        historyReplacedVisibleStream(state.chatMessages, parts, streamReconciliation);
      const liveToolIds = state.toolStreamOrder ?? [];
      if (
        state.chatRunId &&
        (parts.length > 0 ||
          liveToolIds.some((id) => state.toolStreamById.get(id)?.runId === state.chatRunId)) &&
        !isChatRunRecoveryStatus(state.chatRunStartup)
      ) {
        reconcileChatRunStartup(state, { state: "activity", runId: state.chatRunId });
      }
      const persistedToolStreamIds = persistedCurrentToolStreamIds(state.chatMessages, state);
      const allToolsPersisted = liveToolIds.every((id) => persistedToolStreamIds.has(id));
      const reconcileToolStream = () => {
        if (allToolsPersisted) {
          resetToolStream(state, { preserveStreamSegments: state.chatRunId !== null });
        } else {
          prunePersistedToolStreamMessages(state, persistedToolStreamIds);
        }
      };
      if (!parts.length || historyReplacedStream) {
        if (state.chatRunId && historyReplacedStream) {
          retainPersistedStreamPrefix(state);
        }
        reconcileToolStream();
      } else if (!state.chatRunId) {
        publishStream();
        resetToolStream(state);
      } else if (persistedToolStreamIds.size) {
        publishStream({
          includeCurrent: false,
          requirePersistedTool: !allToolsPersisted,
          persistCommentary: true,
        });
        if (!visibleCurrentAssistantStreamTail(state, streamReconciliation.isHiddenStreamText)) {
          state.chatStreamStartedAt = null;
        }
        pruneKeyed();
        reconcileToolStream();
      }
      if (!state.chatRunId) {
        state.chatStream = null;
        state.chatStreamStartedAt = null;
      }
    }

    applyRun(historyProjection.runs, resetStream, observedRunActivity);
    switchTiming?.finish("ok");

    return res;
  } catch (err) {
    await fail(err);
    if (!recovering) {
      read.abort();
    }
    return undefined;
  } finally {
    switchTiming?.cancel();
    if (!recovering) {
      release();
    }
    if (ownsHistoryRequest(state, ownership)) {
      setChatHistoryRetrying(state, "history", false);
      state.chatLoading = false;
    }
  }

  async function fail(err: unknown): Promise<void> {
    if (!isCurrent()) {
      return;
    }
    const missingReadScope = isMissingOperatorReadScopeError(err);
    if (missingReadScope) {
      resetChatHistoryProjection(state, requestAgentId);
      state.chatVerboseLevel = null;
    }
    const timedOut =
      !startup && err instanceof GatewayProtocolRequestTimeoutError && err.method === method;
    if (!timedOut && mayRestoreOwnCancelledInputs(state)) {
      const failed = { ...ownership, version: requests.historyVersion };
      const ownsFailure = () => acceptsHistoryResult(state, failed);
      await loadOwnCancelledInputs(state, ownsFailure);
      if (!ownsFailure()) {
        return;
      }
    }
    const outcome = classifyControlUiErrorOutcome(err);
    if (outcome) {
      switchTiming?.finish(outcome);
    }
    const timedOutTurn = timedOut ? turn : undefined;
    if (
      timedOutTurn &&
      (!isCurrent() ||
        requests.historyLoad.phase !== "in-flight" ||
        state.currentSessionId !== timedOutTurn.sessionId)
    ) {
      return;
    }
    const requiredReset = Boolean(beforeReset || requests.windowReset?.isCurrent());
    const suppressed = Boolean(timedOutTurn && !requiredReset && settled());
    const failure = {
      phase: "failed",
      sessionKey,
      requestAgentId,
      startup,
      message: missingReadScope
        ? formatMissingOperatorReadScopeMessage("session history")
        : formatChatHistoryLoadError(err),
      retryable:
        isRetryableChatReadError(err, method) ||
        (err instanceof GatewayRequestError && err.retryable),
    } as const;
    const waiting = suppressed ? ({ phase: "idle" } as const) : failure;
    if (beforeReset && rejection) {
      rejection.failure = failure;
    }
    setChatHistoryLoad(state, waiting);
    if (timedOutTurn && recovery) {
      recovering = true;
      const ownsResult = () => requests.historyLoad === waiting && ownsTurn();
      void recovery
        .then(
          (result) => {
            if (!ownsResult() || !result.observation) {
              return;
            }
            const page = isHistoryCursor(result) && result.kind === "reset" ? undefined : result;
            if (
              page
                ? (beforeReset && isHistoryCursor(page)) ||
                  !confirmsCompletedTurn(page, timedOutTurn.sessionId, timedOutTurn.runId)
                : !beforeCursorRead || beforeReset
            ) {
              return;
            }
            if (!timedOutTurn.isCurrent()) {
              if (!settled()) {
                return;
              }
              if (page && !isHistoryCursor(page) && page.windowReset) {
                beforeReset ??= getChatSessionProjection(state);
              } else if (page && !requiredReset) {
                inputSnapshot.partial(page, inputRunIds).apply();
                if (!suppressed) {
                  setChatHistoryLoad(state, { phase: "idle" });
                }
                return;
              }
            }
            recover({
              response: { ...result, observation: result.observation },
              inputRunIds,
              inputSnapshot,
              turn,
              beforeReset,
              beforeCursorRead,
            });
          },
          (error: unknown) =>
            isChatHistoryDenied(error) && ownsResult() ? fail(error) : undefined,
        )
        .finally(release);
    }
  }
}
