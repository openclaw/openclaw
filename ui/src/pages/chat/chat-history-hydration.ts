import type { SessionProjectionScope } from "@openclaw/gateway-client/browser";
import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import {
  isVisibleChatHistoryMessage,
  visibleChatHistoryMessages,
} from "../../lib/chat/message-visibility.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import type { prepareHistoryStream as prepareLiveHistoryStream } from "./chat-history-live-stream.ts";
import type { ChatHistoryPagination } from "./chat-history-pagination.ts";
import {
  captureChatHistoryRun,
  chatHistoryRequestParams,
  loadChatHistoryTailPreparation,
  requestSharedHistory,
} from "./chat-history-request.ts";
import { formatChatHistoryLoadError, isRetryableChatReadError } from "./chat-history-retry.ts";
import {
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
  applyHistoryTerminalRun,
} from "./chat-history-stream.ts";
import { prepareChatHistoryTail, prepareChatHistoryPacket } from "./chat-history-window.ts";
import { loadChatLiveTools } from "./chat-live-tools.ts";
import {
  applyChatPendingInputs,
  loadOwnCancelledInputs,
  mayRestoreOwnCancelledInputs,
} from "./chat-pending-inputs.ts";
import { isChatRunRecoveryStatus, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatHistoryHost, ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import {
  getChatSessionProjection,
  readChatSessionPublication,
  type ChatHistoryStartCapability,
  readChatLocalOutputEntries,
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
} from "./stream-segment-pruning.ts";
import { reconcileAuthoritativeTerminalHistory } from "./terminal-message-identity.ts";
import { persistedCurrentToolStreamIds } from "./tool-stream-identity.ts";
import { resetToolStream } from "./tool-stream-state.ts";

const rejectedCursors = new WeakMap<
  NonNullable<ChatState["chatHistoryCursor"]>,
  {
    client: NonNullable<ChatState["client"]>;
    connectionEpoch: number;
    projection: ReturnType<typeof getChatSessionProjection>;
  }
>();

export async function hydrateChatHistory(
  state: ChatHistoryHost,
  client: NonNullable<ChatState["client"]>,
  connectionEpoch: number,
  sessions: ChatHistorySessions,
  sessionKey: string,
  requestAgentId: string | undefined,
  method: "chat.history" | "chat.startup",
  inputRunIds: string[],
  historyKey: (
    cursor: string | undefined,
    history: ReturnType<typeof readChatHistoryState>,
  ) => string,
  sourceReceipt?: { emptySource?: ChatHistoryStartCapability },
): Promise<ObservedChatHistoryResult | undefined> {
  const requests = chatHistoryRequests(state);
  requests.historyRead?.abort();
  const read = new AbortController();
  requests.historyRead = read;
  const ownership = beginHistoryRequest(state, client, connectionEpoch, sessionKey, requestAgentId);
  const isCurrent = () =>
    !read.signal.aborted && state.sessions === sessions && acceptsHistoryResult(state, ownership);
  // Start the producer synchronously; retiring this read releases only its wait.
  const waitForReadDependency = <T>(load: () => Promise<T>) =>
    racePromiseWithAbortSignal(load(), read.signal, (aborted) => aborted.reason);
  const captureRun = () => captureChatHistoryRun(state, isCurrent);
  const readRuns = () => readRunProjections(state, sessionKey, requestAgentId);
  const previousRunProjections = readRuns();
  const previousRunId = state.chatRunId;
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
      method === "chat.startup" &&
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
  const request = (cursor?: string, compactOpening = false) => {
    const requestedCursor = matchesOpeningReceipt(compactOpening) ? undefined : cursor;
    const initialHistory = requests.initialHistory;
    delete requests.initialHistory;
    const historyState = readChatHistoryState(state, requestedCursor);
    const key = historyKey(requestedCursor, historyState);
    const load = requests.historyLoad;
    if (load.phase === "in-flight") {
      load.key = key;
    }
    return requestSharedHistory(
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
        captureRun,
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
    );
  };
  try {
    let admission = requests.subscriptionReady;
    while (admission) {
      const pendingAdmission = admission;
      const ready = await waitForReadDependency(() => pendingAdmission);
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
              startup: method === "chat.startup",
              message: requests.subscriptionError,
              retryable: requests.historyLoad.phase === "failed" && requests.historyLoad.retryable,
            });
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
    const cursor = readChatHistoryCursor(state);
    const receipt = state.chatHistoryCursor;
    let beforeCursorRead = cursor === undefined ? undefined : getChatSessionProjection(state);
    const compactReceipt = matchesOpeningReceipt(true);
    const compactOpening = shouldRequestCompactOpening(state, compactReceipt);
    let compactPageRequested = compactOpening && (cursor === undefined || compactReceipt);
    const { captureHeldHistoryContinuity, readContinuousHeldHistory } =
      cursor && state.chatHistoryPagination.hasNewer
        ? await waitForReadDependency(() => import("./chat-history-held-gap.ts"))
        : {};
    if (!isCurrent()) {
      return undefined;
    }
    const predecessor = cursor ? captureHeldHistoryContinuity?.(state, cursor) : undefined;
    let continuousRead:
      | {
          scope: SessionProjectionScope;
          ownsReader: () => boolean;
          preparePages: typeof import("./chat-history-page-preparation.ts").prepareChatHistoryPages;
        }
      | undefined;
    const beforeRead = readChatSessionPublication(state);
    let response = await request(cursor, compactOpening);
    if (!isCurrent()) {
      return undefined;
    }
    if (
      compactPageRequested &&
      cursor !== undefined &&
      state.chatMessages.length &&
      !isHistoryCursor(response)
    ) {
      const { compactOpeningOverlapsSavedHistory } = await waitForReadDependency(
        loadChatHistoryTailPreparation,
      );
      if (!isCurrent()) {
        return undefined;
      }
      if (!compactOpeningOverlapsSavedHistory(state, response)) {
        compactPageRequested = false;
        response = await request(cursor);
        if (!isCurrent()) {
          return undefined;
        }
      }
    }
    const cursorReset = isHistoryCursor(response) && response.kind === "reset";
    let heldGapPagination: ChatHistoryPagination | undefined;
    if (cursorReset) {
      compactPageRequested = false;
      delete requests.compactOpeningSessionKey;
      if (receipt && beforeCursorRead) {
        const prior = rejectedCursors.get(receipt);
        if (prior?.client === client && prior.connectionEpoch === connectionEpoch) {
          beforeCursorRead = prior.projection;
        } else {
          rejectedCursors.set(receipt, { client, connectionEpoch, projection: beforeCursorRead });
        }
      }
      response = await request();
      if (!isCurrent()) {
        return undefined;
      }
    }
    if (isHistoryCursor(response) && response.kind === "reset") {
      throw new Error("chat history page request returned a cursor reset");
    }
    // Prefix receipts index this exact wire page, never the later held-gap projection.
    let runResponse = response;
    const heldGapRuntime =
      cursorReset && !isHistoryCursor(response)
        ? await waitForReadDependency(() => import("./chat-history-held-gap.ts"))
        : undefined;
    if (!isCurrent()) {
      return undefined;
    }
    const resetHistoryVisibility = heldGapRuntime?.resetHistoryVisibility;
    // Compaction and Stop cursor resets can cut a transcript this pane shows; a window reset asks for a fresh window instead.
    if (heldGapRuntime && !isHistoryCursor(response) && !requests.windowReset?.isCurrent()) {
      const { fillHeldHistoryGap } = heldGapRuntime;
      const filled = await fillHeldHistoryGap(
        state,
        client,
        sessionKey,
        requestAgentId,
        response,
        isCurrent,
        read.signal,
      );
      response = filled.result;
      heldGapPagination = filled.pagination;
      if (!isCurrent()) {
        return undefined;
      }
    }
    if (
      cursorReset &&
      predecessor &&
      readContinuousHeldHistory &&
      !isHistoryCursor(response) &&
      historySessionId(response) === predecessor.scope.sessionId &&
      !requests.windowReset?.isCurrent()
    ) {
      const recovered = await readContinuousHeldHistory(
        state,
        client,
        sessionKey,
        requestAgentId,
        predecessor,
        response.observation,
        isCurrent,
        read.signal,
      );
      if (!recovered) {
        return undefined;
      }
      response = recovered.result;
      // This selected page has its own run receipt and wire-message indices.
      runResponse = response;
      continuousRead = {
        scope: recovered.scope,
        ownsReader: recovered.ownsReader,
        preparePages: recovered.preparePages,
      };
    }
    const inFlightEvents = response.inFlightRun?.events;
    const inFlightRunId = response.inFlightRun?.runId?.trim();
    const liveHistory =
      inFlightEvents?.length || inFlightRunId
        ? await waitForReadDependency(loadChatLiveTools)
        : undefined;
    const run = runResponse.inFlightRun;
    // Race only module delivery so retirement releases this read's wire bodies.
    const progress = run
      ? await waitForReadDependency<
          | typeof import("./chat-history-live-stream.ts")
          | typeof import("./chat-history-progress.ts")
        >(() =>
          run.events?.length === 0
            ? import("./chat-history-live-stream.ts")
            : import("./chat-history-progress.ts"),
        )
      : undefined;
    if (!isCurrent()) {
      return undefined;
    }
    const applyStream: ReturnType<typeof prepareLiveHistoryStream> | undefined =
      run && progress ? await progress.prepareHistoryStream(run, runResponse.messages) : undefined;
    if (!isCurrent()) {
      return undefined;
    }
    const applyHistoryRun =
      liveHistory && inFlightRunId ? liveHistory.applyHistoryInFlightRun : applyHistoryTerminalRun;
    // Load continuity code before capturing mutable view state; a fresh session needs only one tail.
    const tailPreparation =
      !isHistoryCursor(response) &&
      state.currentSessionId &&
      state.currentSessionId === historySessionId(response)
        ? await waitForReadDependency(loadChatHistoryTailPreparation)
        : undefined;
    if (!isCurrent()) {
      return undefined;
    }
    if (continuousRead && !continuousRead.ownsReader()) {
      return undefined;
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
      currentRunProjections: ReturnType<typeof getChatSessionProjection>["runs"],
      resetStream: boolean,
      observedRunActivity?: boolean,
    ) =>
      applyHistoryRun({
        state,
        run: runResponse.inFlightRun,
        applyStream,
        sessionInfo: runResponse.sessionInfo,
        historyRun: runResponse.observation.run,
        previousRunProjections,
        runProjectionsBeforeApply,
        currentRunProjections,
        resetStream,
        observedRunActivity,
      });
    const commitSnapshot = () =>
      commitCurrentChatHistorySnapshot(
        state,
        response.deltaCursor ?? null,
        response.sessionInfo,
        historyState,
      );
    const applyInputs = () => {
      applyChatPendingInputs(state, response.pendingInputs, {
        // A selected-page continuity probe did not query the original tail receipts.
        queriedRunIds: continuousRead ? [] : inputRunIds,
        receipts:
          !previousSessionId || previousSessionId === state.currentSessionId
            ? response.inputReceipts
            : undefined,
      });
      state.chatQueueModeOverride = response.sessionInfo?.queueMode;
      state.chatEffectiveQueueMode = response.sessionInfo?.effectiveQueueMode;
    };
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
      state.currentSessionId = response.sessionInfo.sessionId?.trim() || previousSessionId;
      publishChatSessionProjection(state, {
        ...historyProjection,
        scope: { ...historyProjection.scope, ...readChatSessionProjectionScope(state) },
      });
      applyInputs();
      applyRun(historyProjection.runs, !state.chatRunId || state.chatRunId === previousRunId);
      commitSnapshot();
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
    const sourceEmpty =
      res.totalMessages === 0 &&
      !res.inFlightRun &&
      !res.pendingInputs?.total &&
      !res.pendingInputs?.items.length &&
      readChatSessionPublication(state) === beforeRead;
    const publicationReceipt: {
      publication?: symbol;
      previousPublication?: symbol;
      uninterrupted?: boolean;
    } = {};
    requests.compactOpeningSessionKey =
      compactPageRequested &&
      !res.windowReset &&
      !requests.windowReset?.isCurrent() &&
      !requests.acceptedHistory &&
      previousMessages.length === 0
        ? sessionKey
        : undefined;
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
      !continuousRead &&
      !requests.windowReset?.isCurrent() &&
      res.windowReset !== true &&
      (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId);
    const reconciledHistory = retainsTranscriptIdentity
      ? (tailPreparation?.reconcileHistoryTail({
          sameLeaf:
            previousDisplayedLeafEntryId === undefined ||
            previousDisplayedLeafEntryId === nextDisplayedLeafEntryId,
          nextMessages: visibleMessages,
          nextPagination,
          nextSessionId,
          previousMessages: previousTerminalMessages,
          previousPagination,
          previousSessionId,
        }) ?? null)
      : null;
    const scope = readChatSessionProjectionScope(state, {
      sessionKey,
      agentId: requestAgentId,
      sessionId: nextSessionId,
      ...(hasActiveLeafEntryId ? { activeLeafEntryId: nextDisplayedLeafEntryId } : {}),
    });
    const authoritativeMessages = reconciledHistory?.messages ?? visibleMessages;
    if (continuousRead) {
      // Check current local replies at this synchronous publication, including
      // commands received while the continuity request was pending.
      const prepared = continuousRead.preparePages(
        state,
        [res],
        "around",
        readChatLocalOutputEntries(state),
        { messages: [], pagination: { hasMore: false }, scope },
      );
      if (!prepared.fits) {
        throw new Error(t("chat.thread.historyCapacity"));
      }
      heldGapPagination = prepared.pagination;
    }
    state.chatHistoryPagination =
      heldGapPagination ??
      (reconciledHistory && previousPagination.hasNewer
        ? previousPagination
        : reconciledHistory?.retainedCoverage && tailPreparation
          ? tailPreparation.extendChatHistoryWindow(
              previousPagination,
              previousTerminalMessages,
              visibleMessages,
              nextPagination,
              res.newerCursor,
              "tail",
              reconciledHistory.pagination,
              prepareChatHistoryPacket(visibleMessages, nextPagination, res.newerCursor),
            )
          : prepareChatHistoryTail(
              visibleMessages,
              nextPagination,
              res.newerCursor,
              prepareChatHistoryPacket(visibleMessages, nextPagination, res.newerCursor),
            ));
    state.chatSubmissions?.observeInitialSession(sessionKey, client, nextSessionId);
    const historyProjection = reduceChatSessionProjection(
      state,
      {
        type: "snapshotLoaded",
        messages: authoritativeMessages,
        options: {
          shouldIncludeMessage:
            cursorReset &&
            beforeCursorRead &&
            resetHistoryVisibility &&
            !nextPagination.hasMore &&
            !nextPagination.hasNewer
              ? resetHistoryVisibility(state, beforeCursorRead, res, authoritativeMessages)
              : isVisibleChatHistoryMessage,
        },
      },
      {
        scope,
        publicationReceipt,
        localOutputScope: continuousRead?.scope,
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
    delete requests.windowReset;
    state.currentSessionId = nextSessionId;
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
      const parts = visibleAssistantStreamParts(state, streamReconciliation);
      const historyReplacedStream =
        !res.inFlightRun &&
        historyReplacedVisibleStream(state.chatMessages, parts, streamReconciliation);
      const liveToolIds = state.toolStreamOrder ?? [];
      if (
        state.chatRunId &&
        (parts.length > 0 || liveToolIds.length > 0) &&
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

    if (
      sourceReceipt &&
      sourceEmpty &&
      publicationReceipt.publication &&
      publicationReceipt.previousPublication === beforeRead &&
      publicationReceipt.uninterrupted
    ) {
      sourceReceipt.emptySource = {
        publication: publicationReceipt.publication,
        scope: historyProjection.scope,
      };
    }
    return res;
  } catch (err) {
    if (!isCurrent()) {
      return undefined;
    }
    const missingReadScope = isMissingOperatorReadScopeError(err);
    if (missingReadScope) {
      resetChatHistoryProjection(state, requestAgentId);
      state.chatVerboseLevel = null;
    }
    const failedRead = requests.historyRead;
    const ownsFailure = () =>
      requests.historyRead === failedRead &&
      state.sessionKey === sessionKey &&
      state.client === client &&
      state.connectionEpoch === connectionEpoch;
    if (mayRestoreOwnCancelledInputs(state)) {
      await loadOwnCancelledInputs(state, ownsFailure);
    }
    if (!ownsFailure()) {
      return undefined;
    }
    setChatHistoryLoad(state, {
      phase: "failed",
      sessionKey,
      requestAgentId,
      startup: method === "chat.startup",
      message: missingReadScope
        ? formatMissingOperatorReadScopeMessage("session history")
        : formatChatHistoryLoadError(err),
      retryable:
        isRetryableChatReadError(err, method) ||
        (err instanceof GatewayRequestError && err.retryable),
    });
  } finally {
    if (requests.historyRead === read) {
      delete requests.historyRead;
    }
    if (ownsHistoryRequest(state, ownership)) {
      setChatHistoryRetrying(state, "history", false);
      state.chatLoading = false;
    }
  }
  return undefined;
}
