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
import { t } from "../../i18n/index.ts";
import {
  isVisibleChatHistoryMessage,
  visibleChatHistoryMessages,
} from "../../lib/chat/message-visibility.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { isCompletedAssistantReply, hasTerminalRunOutcome } from "./chat-assistant-reply.ts";
import type { prepareHistoryStream as prepareLiveHistoryStream } from "./chat-history-live-stream.ts";
import * as tail from "./chat-history-pagination.ts";
import {
  type ChatHistoryRecovery,
  captureChatHistoryRun,
  chatHistoryRequestParams,
  readStartupCommands,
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
  pendingHistoryGaps,
  commitCurrentChatHistorySnapshot,
} from "./chat-history-snapshot.ts";
import {
  type InterruptedHistoryTail,
  acquireHistoryRead,
  beginHistoryRequest,
  chatHistoryRequests,
  getAcceptedChatHistorySession,
  interruptedTailRetries,
  matchesChatSendTarget,
  ownsChatInputHistory,
  ownsHistoryRequest,
  acceptsHistoryResult,
  resetChatHistoryProjection,
  retireInitialChatSnapshot,
  setChatHistoryLoad,
  setChatHistoryRetrying,
  shouldRequestCompactOpening,
} from "./chat-history-state.ts";
import { readRunProjections, applyHistoryRun } from "./chat-history-stream.ts";
import {
  applyChatPendingInputs,
  confirmedInputReceipts,
  getChatPendingInputs,
  loadOwnCancelledInputs,
  mayRestoreOwnCancelledInputs,
  loadPendingInputRuntime,
  observeOwnCancellationRuns,
  readChatInputRunIds,
  reconcilePendingInputPage,
} from "./chat-pending-inputs.ts";
import type { CommitOwnInputs } from "./chat-pending-inputs.types.ts";
import { isContextCompactionMessage } from "./chat-progress.ts";
import { observeReconnectHistoryIdentity } from "./chat-reconnect-reply.ts";
import type { ChatHistoryHost, ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import {
  getChatSessionProjection,
  readChatSessionProjectionScope,
  reduceChatSessionProjection,
  publishChatSessionProjection,
} from "./history-merge.ts";
import { restoreSavedRecordings } from "./saved-recordings.ts";
import { applyHistoryDeltaMessages } from "./session-message-apply.ts";
import { readChatHistoryCursor, readChatHistoryState } from "./session-message-cache.ts";
import {
  isLiveTerminalForRun,
  reconcileAuthoritativeTerminalHistory,
} from "./terminal-message-identity.ts";
import { resetToolStream } from "./tool-stream-state.ts";

type ResetOwner =
  | ChatState["chatHistoryCursor"]
  | ReturnType<typeof chatHistoryRequests>["windowReset"];
type ResetRead = {
  client: NonNullable<ChatState["client"]>;
  connectionEpoch: number;
  projection: ReturnType<typeof getChatSessionProjection>;
  reset: boolean;
  runId?: string;
  failure?: Extract<ReturnType<typeof chatHistoryRequests>["historyLoad"], { phase: "failed" }>;
};
const resetReads = new WeakMap<NonNullable<ResetOwner | ResetRead["failure"]>, ResetRead>();

function loadHeldHistoryGap() {
  return import("./chat-history-held-gap.ts");
}

export function restoreHistoryTail(
  state: ChatState,
  current: () => boolean,
  active?: AbortController,
  messages: readonly unknown[] = state.chatMessages,
  deltaSessionId?: string | null,
) {
  const gap = pendingHistoryGaps.get(state.chatHistoryPagination)?.(deltaSessionId);
  const rows = messages.filter(
    (row): row is object =>
      tail.pendingTailEntry(row) && (active !== undefined || !tail.tailEntryRetries.has(row)),
  );
  if (!rows.length && !gap) {
    return undefined;
  }
  const { read, release } = active
    ? { read: active, release: undefined }
    : acquireHistoryRead(chatHistoryRequests(state));
  const { signal } = read;
  const entries =
    rows.length &&
    loadHeldHistoryGap().then((page) => page.recoverTailEntries(state, current, signal, rows));
  return Promise.allSettled([gap?.(current, signal), entries]).then((): undefined => {
    release?.();
  });
}

function lastHistoryMessage(messages: readonly unknown[] | undefined, delta = false) {
  const unwrap = (entry: unknown) => (delta ? asOptionalRecord(entry)?.message : entry);
  return unwrap(messages?.findLast((entry) => !isContextCompactionMessage(unwrap(entry))));
}

function completedReply(messages: unknown[] | undefined, runId?: string, delta = false) {
  const message = lastHistoryMessage(messages, delta);
  const identity = readSessionMessageIdentity(message);
  if (identity?.role !== "assistant" || identity.isImported) {
    return undefined;
  }
  if (runId === undefined) {
    return (identity.id || identity.sequence !== null) && isCompletedAssistantReply(message)
      ? message
      : undefined;
  }
  return (identity.runId === runId || isLiveTerminalForRun(message, runId)) &&
    isCompletedAssistantReply(message, runId)
    ? message
    : undefined;
}

function hasCompletedReply(messages: unknown[] | undefined, runId: string, delta = false): boolean {
  return completedReply(messages, runId, delta) !== undefined;
}

function confirmsCompletedTurn(
  result: ChatHistoryResult | ChatHistoryDeltaResult,
  sessionId: string,
  runId: string,
  displayed: boolean,
): boolean {
  if (
    historySessionId(result) !== sessionId ||
    result.inFlightRun ||
    result.sessionInfo?.hasActiveRun ||
    result.sessionInfo?.activeRunIds?.length ||
    result.sessionInfo?.status !== "done"
  ) {
    return false;
  }
  const last = result.sessionInfo.lastRunId;
  if (last && last !== runId) {
    return false;
  }
  const delta = isHistoryCursor(result);
  return (
    (last === runId && (displayed || (!delta && result.sessionInfo.silentReplyRunId === runId))) ||
    hasCompletedReply(result.messages, runId, delta)
  );
}

function restoreMissingOwnInputs(
  state: ChatHistoryHost,
  ownsFailure: () => boolean,
  commit: CommitOwnInputs,
  invited: boolean,
) {
  const view = getChatPendingInputs(state);
  const candidates = view?.ownCancellationRuns;
  const preservePage =
    view &&
    (view.request ||
      view.error ||
      view.before !== undefined ||
      view.page.total ||
      view.page.items.length ||
      view.queuedCount);
  const queued =
    view &&
    (view.queuedInputs.length ||
      (candidates?.size &&
        ((preservePage && view.before === undefined) ||
          Array.from(candidates.values()).some((input) => input.confirmed))))
      ? view.queuedInputs
      : undefined;
  if (!mayRestoreOwnCancelledInputs(state) || (queued ? !invited : preservePage)) {
    return undefined;
  }
  const requests = chatHistoryRequests(state);
  if (requests.ownInputLookup?.current()) {
    return requests.ownInputLookup.resume(ownsFailure, commit);
  }
  const sessionId = state.currentSessionId;
  const revision = view?.revision;
  const runId = state.chatRunId;
  const generation = state.chatRunLifecycleGeneration ?? 0;
  const sameTurn = () =>
    state.chatRunId
      ? state.chatRunId === runId && (state.chatRunLifecycleGeneration ?? 0) === generation
      : (state.chatRunLifecycleGeneration ?? 0) === generation + (runId ? 1 : 0);
  const owner = { isCurrent: ownsFailure, commit };
  const current = (): boolean =>
    requests.ownInputLookup?.current === current &&
    owner.isCurrent() &&
    sameTurn() &&
    state.currentSessionId === sessionId &&
    getChatPendingInputs(state) === view &&
    (queued !== undefined || view?.revision === revision);
  const lookup = loadOwnCancelledInputs(
    state,
    current,
    (apply) => owner.commit(apply),
    queued,
  ).finally(() => {
    if (requests.ownInputLookup?.current === current) {
      delete requests.ownInputLookup;
    }
  });
  requests.ownInputLookup = {
    current,
    resume(isCurrent, nextCommit) {
      owner.isCurrent = isCurrent;
      owner.commit = nextCommit;
      return lookup;
    },
  };
  return lookup;
}

function captureInputs(state: ChatHistoryHost) {
  const view = getChatPendingInputs(state);
  const fallbackRevision = view?.ownOnly ? view.revision : undefined;
  const request = view?.request;
  const snapshot = (partial = false) => {
    const queued = view?.queuedInputs;
    const page = view?.page;
    return (input?: NonNullable<typeof queued>[number]) =>
      view === getChatPendingInputs(state) &&
      (partial || !view?.request || view.request === request) &&
      ((view?.page === page &&
        (view?.queuedInputs === queued ||
          Boolean(
            partial &&
            input &&
            (input.queued ? queued?.includes(input) : page?.items.includes(input)),
          ))) ||
        (request?.accepted !== undefined &&
          view?.page === request.accepted.page &&
          view.queuedInputs === request.accepted.queuedInputs));
  };
  const matches = snapshot();
  const current = () =>
    matches() &&
    (fallbackRevision === undefined ||
      (view?.ownOnly === true &&
        view.revision === fallbackRevision &&
        view.before === undefined &&
        !view.request &&
        !view.dismissing?.size));
  let issued: ReturnType<typeof snapshot> = () => false;
  return {
    view,
    request,
    current,
    canReplaceFallback: (page: ChatHistoryResult["pendingInputs"]) =>
      page !== undefined && fallbackRevision !== undefined && current(),
    issue: () => {
      issued = snapshot(true);
    },
    issued: (input?: NonNullable<typeof view>["queuedInputs"][number]) => issued(input),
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
  completedRunId?: string,
  interruptedTail?: InterruptedHistoryTail,
): Promise<ObservedChatHistoryResult | undefined> {
  const requests = chatHistoryRequests(state);
  const startup = method === "chat.startup";
  const retry = requests.historyLoad.phase === "failed" ? requests.historyLoad : undefined;
  const pendingOwn = requests.ownInputLookup?.current() ? requests.ownInputLookup : undefined;
  const previousRead = requests.historyRead;
  if (previousRead) {
    if (interruptedTail) {
      interruptedTailRetries.set(previousRead.signal, (interruptedTail.selected ??= []));
    }
    previousRead.abort();
    interruptedTailRetries.delete(previousRead.signal);
  }
  const { read, release: releaseRead } = acquireHistoryRead(requests);
  const ownership = beginHistoryRequest(state, client, connectionEpoch, sessionKey, requestAgentId);
  const switchTiming = claimControlUiSessionSwitch() ?? claimControlUiAppOpen();
  const recoveryScope = client.recoveryScope;
  let inputRunIds = requestedRunIds;
  let inputSnapshot = recovered?.inputSnapshot ?? captureInputs(state);
  const role = getAcceptedChatHistorySession(state)?.sharingRole;
  const invited = role === "member" || role === "viewer";
  const watching =
    !startup && invited && mayRestoreOwnCancelledInputs(state) ? inputSnapshot.view : undefined;
  if (watching) {
    observeOwnCancellationRuns(watching);
  }
  const ownsTarget = () =>
    (!recoveryScope ||
      (!client.offlineRecoveryRetired && client.recoveryScope === recoveryScope)) &&
    acceptsHistoryResult(state, ownership);
  const isCurrent = () => !read.signal.aborted && ownsTarget();
  const commitOwnInputs: CommitOwnInputs = (apply) => {
    const current = inputSnapshot.current();
    const issued = current && inputSnapshot.issued();
    apply();
    if (current || getChatPendingInputs(state)?.ownOnly) {
      inputSnapshot = captureInputs(state);
      if (issued) {
        inputSnapshot.issue();
      }
    }
  };
  const resumedLookup = pendingOwn?.resume(ownsTarget, commitOwnInputs);
  const readRuns = () => readRunProjections(state, sessionKey, requestAgentId);
  const atRead = getChatSessionProjection(
    state,
    readChatSessionProjectionScope(state, { sessionKey, agentId: requestAgentId }),
  );
  const previousRunId = state.chatRunId;
  const currentTurn = !startup
    ? captureChatHistoryRun(state, isCurrent, completedRunId)
    : undefined;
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
    completedReply(state.chatMessages, turn.runId);
  const originalLeaf = state.chatDisplayedLeafEntryId;
  const originalCursor = state.chatHistoryCursor;
  const ownsTurn = () =>
    turn &&
    state.chatDisplayedLeafEntryId === originalLeaf &&
    state.chatHistoryCursor === originalCursor &&
    (turn.isCurrent() || (isCurrent() && endedHere()));
  let retainedHistory: ChatHistoryRecovery | undefined;
  let resetOwner: ResetOwner;
  let beforeReset = recovered?.beforeReset;
  let resetRunId = turn?.runId;
  let beforeCursorRead = recovered?.beforeCursorRead;
  const rememberRead = (failure?: ResetRead["failure"]) => {
    const owner = resetOwner ?? failure;
    if (owner) {
      resetReads.set(owner, {
        client,
        connectionEpoch,
        projection: beforeReset ?? beforeCursorRead ?? atRead,
        runId: resetRunId,
        reset: Boolean(beforeReset),
        failure,
      });
    }
  };
  let continuation: Promise<void> | undefined;
  let waiting: typeof requests.historyLoad;
  const release = () => {
    if (requests.historyRead === read) {
      releaseRead();
      const refresh = requests.historyLoad.phase === "in-flight" && requests.historyLoad.refresh;
      if (
        watching &&
        !(refresh && acceptsHistoryResult(state, { ...ownership, version: refresh.version }))
      ) {
        delete watching.ownCancellationRuns;
      }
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
            receipt.commandRevision,
          ),
        )
    );
  };
  const request = async (cursor?: string, compactOpening = false) => {
    const matchesReceipt = matchesOpeningReceipt(compactOpening);
    const requestedCursor = matchesReceipt ? undefined : cursor;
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
        onDispatch: inputSnapshot.issue,
        canReusePendingInputs: () =>
          !getChatPendingInputs(state)?.ownOnly && !requests.ownInputLookup?.current(),
        captureRun: (pending) => {
          retainedHistory = pending && ownsTurn() ? pending : undefined;
          return pending ? retainedHistory && turn : captureChatHistoryRun(state, isCurrent);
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
      matchesReceipt
        ? initialHistory?.commandRevision
        : method === "chat.startup"
          ? readStartupCommands(state)?.revision
          : undefined,
    );
    retainedHistory = undefined;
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
          const failure = requests.subscriptionError;
          if (failure) {
            setChatHistoryLoad(state, {
              phase: "failed",
              sessionKey,
              requestAgentId,
              startup,
              ...failure,
              retryable: requests.historyLoad.phase === "failed" && requests.historyLoad.retryable,
            });
            if (failure.outcome) {
              switchTiming?.finish(failure.outcome);
            }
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
    const localReset = requests.windowReset?.isCurrent() ? requests.windowReset : undefined;
    resetOwner = state.chatHistoryCursor ?? localReset;
    const receipt = resetOwner ?? retry;
    const saved = receipt && resetReads.get(receipt);
    const prior =
      saved?.client === client &&
      saved.connectionEpoch === connectionEpoch &&
      saved.projection.scope.sessionId === atRead.scope.sessionId
        ? saved
        : undefined;
    const retryRead = retry && prior?.failure === retry ? retry : undefined;
    if (prior && (prior.reset || retryRead)) {
      resetRunId ??= prior.runId;
      beforeCursorRead ??= prior.projection;
      if (prior.reset && retryRead) {
        beforeReset ??= prior.projection;
        cursor = undefined;
      }
    }
    if (cursor !== undefined) {
      beforeCursorRead ??= getChatSessionProjection(state);
    } else if (localReset) {
      beforeReset ??= beforeCursorRead ?? atRead;
      rememberRead();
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
      const { compactOpeningOverlapsSavedHistory } = await loadHeldHistoryGap();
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
      beforeReset ??= beforeCursorRead ?? atRead;
      rememberRead();
      if (!resumedLookup && !inputSnapshot.view?.ownOnly) {
        inputSnapshot = captureInputs(state);
      }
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
    const heldSession = state.currentSessionId;
    const {
      fillHeldHistoryGap,
      historyReplacement,
      prepareHeldHistory,
      pruneReplacedHistoryTools,
    }: Partial<typeof import("./chat-history-held-gap.ts")> = (
      isHistoryCursor(response)
        ? heldSession &&
          physical &&
          heldSession !== physical &&
          state.toolStreamOrder.some((id) => state.toolStreamById.get(id)?.retainedAfterSend)
        : heldSession ||
          state.chatStream ||
          state.chatStreamSegments.length ||
          state.toolStreamOrder.length
    )
      ? await loadHeldHistoryGap()
      : {};
    if (!isCurrent()) {
      return undefined;
    }
    if (
      beforeReset &&
      !isHistoryCursor(response) &&
      !requests.windowReset?.isCurrent() &&
      heldSession &&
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
    if (!isHistoryCursor(response) && (response.windowReset || requests.windowReset?.isCurrent())) {
      beforeReset ??= beforeCursorRead ?? atRead;
    }
    if (
      beforeReset &&
      !resetRunId &&
      !isHistoryCursor(response) &&
      resolveChatHistoryPagination(response).hasMore
    ) {
      const shown = transcriptRunId(lastHistoryMessage(atRead.messages));
      if (shown && atRead.runs[shown]?.status === "completed") {
        resetRunId = shown;
      }
    }
    const displayed = resetRunId && beforeReset && completedReply(state.chatMessages, resetRunId);
    const decision =
      displayed && resetRunId && heldSession && !isHistoryCursor(response)
        ? historyReplacement?.(
            state,
            response,
            resetRunId,
            displayed,
            atRead.messages.includes(displayed),
            hasCompletedReply(response.messages, resetRunId),
          )
        : undefined;
    if (decision === "incomplete") {
      if (retryRead) {
        rememberRead(retryRead);
        setChatHistoryLoad(state, retryRead);
        return undefined;
      }
      throw new GatewayRequestError({
        message: t("chat.historyUnavailableTitle"),
        retryable: true,
      });
    }
    if (
      !nextSessionId ||
      nextSessionId !== state.chatInputRecall?.sessionId ||
      (!isHistoryCursor(response) && response.windowReset)
    ) {
      state.resetChatInputHistoryNavigation?.();
    }
    retireInitialChatSnapshot(state);
    const previousSessionId = state.currentSessionId ?? null;
    let applyPartial:
      | ReturnType<typeof import("./chat-pending-inputs.runtime.ts").preparePartialInputs>["apply"]
      | undefined;
    const dispatchedAt = response.observation.pendingInputRevision;
    const newerInputs =
      dispatchedAt !== undefined &&
      inputSnapshot.view &&
      inputSnapshot.view.revision > dispatchedAt &&
      !inputSnapshot.canReplaceFallback(response.pendingInputs) &&
      !inputSnapshot.issued();
    if (
      previousSessionId === nextSessionId &&
      (!inputSnapshot.current() ||
        newerInputs ||
        (!response.pendingInputs && (resumedLookup || inputSnapshot.view?.ownOnly)))
    ) {
      const { preparePartialInputs } =
        loadPendingInputRuntime.peek() ?? (await loadPendingInputRuntime());
      if (!isCurrent() || (state.currentSessionId ?? null) !== previousSessionId) {
        return undefined;
      }
      const partial = preparePartialInputs(state, inputSnapshot, response, inputRunIds);
      response = partial.response;
      applyPartial = partial.apply;
    }
    const previousMessages = state.chatMessages;
    const previousDisplayedLeafEntryId = state.chatDisplayedLeafEntryId;
    const previousHistoryState = readChatHistoryState(state, readChatHistoryCursor(state));
    if (
      response.metadata &&
      response.metadata.commands === undefined &&
      response.stateRevision?.commands
    ) {
      const retained = readStartupCommands(state);
      if (retained?.revision === response.stateRevision.commands) {
        response.metadata = { ...response.metadata, commands: retained.commands };
      }
    }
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
        [atRead.runs, runProjectionsBeforeApply, currentRunProjections],
        resetStream,
        applyStream,
        observedRunActivity,
      );
    const commitSnapshot = (continuedFrom?: tail.ChatHistoryPagination) =>
      commitCurrentChatHistorySnapshot(
        state,
        response.deltaCursor ?? null,
        response.sessionInfo,
        historyState,
        continuedFrom,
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
      if (startup || !requests.acceptedHistory || sessionId !== previousSessionId) {
        void restoreSavedRecordings(state, response).catch(() => {});
      }
    };
    const applyInputs = () => {
      state.chatQueueModeOverride = response.sessionInfo?.queueMode;
      state.chatEffectiveQueueMode = response.sessionInfo?.effectiveQueueMode;
      if (applyPartial) {
        return applyPartial(recovered ? "recovered" : "foreground");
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
      pruneReplacedHistoryTools?.(state);
    }
    if (isHistoryCursor(response)) {
      if (!response.sessionInfo) {
        throw new Error("chat history delta omitted uncached session metadata");
      }
      const runActive = isSessionRunStateActive(response.sessionInfo);
      const historyProjection = applyHistoryDeltaMessages(state, response.messages, runActive);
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
      if (previousSessionId === state.currentSessionId) {
        continuation = restoreHistoryTail(state, isCurrent, read, undefined, nextSessionId);
      }
      return {
        messages: state.chatMessages,
        deltaCursor: response.deltaCursor,
        stateRevision: response.stateRevision,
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
    const rows = res.boundedTail === true ? messages.map(tail.boundedHistoryRow) : messages;
    const visibleMessages = visibleChatHistoryMessages(rows);
    const previousTerminalMessages = reconcileAuthoritativeTerminalHistory({
      host: state,
      previousMessages,
      sessionKey,
      visibleMessages,
    });
    const hasActiveLeafEntryId =
      Object.hasOwn(res.sessionInfo ?? {}, "activeLeafEntryId") ||
      Boolean(
        res.boundedTail &&
        previousSessionId &&
        nextSessionId &&
        previousSessionId !== nextSessionId,
      );
    const nextDisplayedLeafEntryId = hasActiveLeafEntryId
      ? res.sessionInfo?.activeLeafEntryId?.trim() || null
      : (previousDisplayedLeafEntryId ?? null);
    const held = prepareHeldHistory?.(state, res, {
      heldSession,
      beforeReset,
      nextSessionId,
      nextDisplayedLeafEntryId,
      previousMessages: previousTerminalMessages,
      visibleMessages,
      nextPagination,
    });
    const reconciledHistory = held?.tail;
    const authoritativeMessages = reconciledHistory?.messages ?? visibleMessages;
    const scope = readChatSessionProjectionScope(state, {
      sessionKey,
      agentId: requestAgentId,
      sessionId: nextSessionId,
      ...(hasActiveLeafEntryId ? { activeLeafEntryId: nextDisplayedLeafEntryId } : {}),
    });
    state.chatSubmissions?.observeInitialSession(sessionKey, client, nextSessionId);
    const adoptsFinal =
      displayed &&
      !authoritativeMessages.includes(displayed) &&
      (decision === "replace" ||
        (decision === "keep" && held?.replacesPrompt() && completedReply(visibleMessages)));
    const historyProjection = reduceChatSessionProjection(
      state,
      {
        type: "snapshotLoaded",
        messages: authoritativeMessages,
        options: {
          shouldIncludeMessage:
            held?.prepareSnapshot(resetRunId, displayed, Boolean(adoptsFinal)) ??
            isVisibleChatHistoryMessage,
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
    commitSnapshot(reconciledHistory?.continuedFrom);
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
      if (held) {
        held.reconcileStream();
      } else {
        resetToolStream(state, { preserveStreamSegments: state.chatRunId !== null });
      }
      if (!state.chatRunId) {
        state.chatStream = null;
        state.chatStreamStartedAt = null;
      }
    }

    applyRun(historyProjection.runs, resetStream, observedRunActivity);
    switchTiming?.finish("ok");
    if (res.boundedTail && (!beforeReset || res.windowReset === true)) {
      continuation = restoreHistoryTail(state, isCurrent, read);
    }

    return res;
  } catch (err) {
    await fail(err);
    if (!retainedHistory || !continuation) {
      read.abort();
    }
    const failed = requests.historyLoad;
    if (interruptedTail && failed.phase === "failed" && failed.resumeEntries) {
      const { accepted, leaf, rows } = interruptedTail;
      const current = () =>
        requests.historyLoad === failed &&
        requests.acceptedHistory === accepted &&
        ownsTarget() &&
        matchesChatSendTarget(state, accepted) &&
        state.chatDisplayedLeafEntryId === leaf &&
        !client.offlineRecoveryRetired &&
        accepted.recoveryScope === client.recoveryScope;
      if (current()) {
        if (failed.outcome === "timeout") {
          for (const resumeRetry of interruptedTail.selected ?? []) {
            resumeRetry();
          }
        }
        void restoreHistoryTail(state, current, undefined, rows);
      }
    }
    return undefined;
  } finally {
    switchTiming?.cancel();
    const remaining = continuation ?? resumedLookup;
    if (remaining) {
      void remaining.finally(release);
    } else {
      release();
    }
    if (ownsHistoryRequest(state, ownership)) {
      setChatHistoryRetrying(state, "history", false);
      state.chatLoading = false;
    }
  }

  async function fail(err: unknown): Promise<void> {
    if (!isCurrent() || (retainedHistory && isChatHistoryDenied(err) && !ownsTurn())) {
      return;
    }
    const missingReadScope = isMissingOperatorReadScopeError(err);
    if (missingReadScope) {
      resetChatHistoryProjection(state, requestAgentId);
      state.chatVerboseLevel = null;
    }
    const timedOut =
      !startup && err instanceof GatewayProtocolRequestTimeoutError && err.method === method;
    const retainedFailure = retainedHistory !== undefined && !missingReadScope;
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
    const settledAtDeadline = Boolean(timedOutTurn && settled());
    const suppressed = settledAtDeadline && !requiredReset;
    const failure = {
      phase: "failed",
      sessionKey,
      requestAgentId,
      startup,
      resumeEntries: !startup && !requiredReset && !isChatHistoryDenied(err),
      message: missingReadScope
        ? formatMissingOperatorReadScopeMessage("session history")
        : formatChatHistoryLoadError(err),
      retryable:
        isRetryableChatReadError(err, method) ||
        (err instanceof GatewayRequestError && err.retryable),
      outcome,
    } as const;
    waiting = suppressed ? { phase: "idle" } : failure;
    if (beforeReset || (resetRunId && !suppressed)) {
      rememberRead(failure);
    }
    setChatHistoryLoad(state, waiting);
    if (!timedOut && !retainedFailure) {
      if ((!resumedLookup || missingReadScope) && mayRestoreOwnCancelledInputs(state)) {
        const failed = { ...ownership, version: requests.historyVersion };
        await loadOwnCancelledInputs(
          state,
          () => requests.historyLoad === waiting && acceptsHistoryResult(state, failed),
        );
      }
      return;
    }
    if (continuation) {
      return;
    }
    const ownsResult = () => requests.historyLoad === waiting && Boolean(ownsTurn());
    const restore = (owns: () => boolean) =>
      restoreMissingOwnInputs(state, owns, commitOwnInputs, invited);
    if (timedOutTurn && retainedHistory) {
      if (!ownsResult()) {
        return;
      }
      const lookup = invited ? restore(ownsResult) : undefined;
      const settledHistory = retainedHistory.then(
        async (result) => {
          if (!ownsResult() || !result.observation) {
            return;
          }
          const page = isHistoryCursor(result) && result.kind === "reset" ? undefined : result;
          const replacement = page && !isHistoryCursor(page) && (page.windowReset || requiredReset);
          const assessment = replacement
            ? await loadHeldHistoryGap().catch(() => undefined)
            : undefined;
          if (replacement && (!assessment || !ownsResult())) {
            return;
          }
          const { sessionId, runId } = timedOutTurn;
          const current = timedOutTurn.isCurrent();
          const displayed = !current && settled();
          if (!current && !displayed) {
            return;
          }
          if (page) {
            if (beforeReset && isHistoryCursor(page)) {
              return;
            }
            if (!current && replacement) {
              const decision = assessment?.historyReplacement(
                state,
                page,
                runId,
                displayed,
                settledAtDeadline,
                hasCompletedReply(page.messages, runId),
              );
              if (decision !== "replace" && decision !== "keep") {
                return;
              }
            } else if (!confirmsCompletedTurn(page, sessionId, runId, !current)) {
              return;
            }
          } else if (!beforeCursorRead || beforeReset) {
            return;
          }
          if (!current) {
            if (replacement) {
              beforeReset ??= atRead;
            } else if (page && !requiredReset) {
              const { view } = inputSnapshot;
              const hasRows = page.pendingInputs?.items.length;
              if (inputSnapshot.canReplaceFallback(page.pendingInputs)) {
                applyChatPendingInputs(state, page.pendingInputs, {
                  receipts: page.inputReceipts,
                  queriedRunIds: inputRunIds,
                });
              } else if (hasRows || page.inputReceipts?.length) {
                if (
                  hasRows ||
                  view?.request ||
                  view?.page.items.length ||
                  view?.queuedInputs.length
                ) {
                  const pending =
                    loadPendingInputRuntime.peek() ??
                    (await loadPendingInputRuntime().catch((error: unknown) =>
                      ownsResult() ? fail(error) : undefined,
                    ));
                  if (!pending || !ownsResult() || !settled()) {
                    return;
                  }
                  pending.preparePartialInputs(state, inputSnapshot, page, inputRunIds).apply();
                } else if (view === getChatPendingInputs(state) && !view?.ownOnly) {
                  const confirmed = confirmedInputReceipts(page.inputReceipts, inputRunIds);
                  if (confirmed?.length) {
                    reconcilePendingInputPage(state, undefined, confirmed);
                  }
                }
              }
              if (!suppressed) {
                waiting = { phase: "idle" };
                setChatHistoryLoad(state, waiting);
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
        (error: unknown) => (isChatHistoryDenied(error) && ownsResult() ? fail(error) : undefined),
      );
      continuation = settledHistory.then(
        () => lookup ?? (ownsResult() ? restore(ownsResult) : undefined),
      );
    } else {
      continuation = restore(
        retainedFailure ? ownsResult : () => requests.historyLoad === waiting && ownsTarget(),
      );
    }
  }
}
