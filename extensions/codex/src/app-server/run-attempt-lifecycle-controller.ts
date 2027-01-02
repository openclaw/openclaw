import {
  createAgentHarnessAttemptLifecycle,
  checkPluginRuntimeRefreshPending,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  embeddedAgentLog,
  FAST_MODE_AUTO_PROGRESS_KIND,
  formatErrorMessage,
  formatFastModeAutoProgressText,
  resolveAgentRunAbortLifecycleFields,
  resolveFastModeForElapsed,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { terminateCodexBackgroundTerminals } from "./attempt-client-cleanup.js";
import { readCodexNotificationItem, readRawResponseToolCallId } from "./attempt-notifications.js";
import { itemName } from "./event-projector-items.js";
import {
  recordNativeWaitResults,
  type CodexNativeSubagentDeliveryReceipts,
  type NativeWaitDecision,
  type NativeWaitGroup,
} from "./native-subagent-delivery-receipts.js";
import { readCodexNativeSubagentNotification } from "./native-subagent-notification.js";
import { openNativeWaitInputWindow } from "./native-wait-input.js";
import {
  CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
  isJsonObject,
  type CodexDynamicToolCallParams,
  type CodexServerNotification,
} from "./protocol.js";
import { buildCodexLifecycleTerminalMeta } from "./run-attempt-lifecycle-terminal.js";
import { emitCodexAppServerEvent } from "./run-attempt-lifecycle.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import type { CodexAttemptTurnState } from "./run-attempt-turn-state.js";

const SCRIPT_RESULT_WAIT_MS = 1_000;

function readWaitTargets(args: unknown): ReadonlySet<string> | undefined {
  if (typeof args !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(args);
    if (!isJsonObject(parsed)) {
      return undefined;
    }
    const targets = parsed.targets ?? parsed.ids;
    return Array.isArray(targets) && targets.length && targets.every((t) => typeof t === "string")
      ? new Set(targets)
      : undefined;
  } catch {
    return undefined;
  }
}

export function createCodexAttemptLifecycleController(
  resources: StartedCodexAttemptResources,
  turnRuntime: CodexAttemptTurnState,
  waitForNativeItems: (signal: AbortSignal) => Promise<void>,
) {
  const { prompt, state: resourceState, trajectoryRecorder } = resources;
  const { connection } = prompt.context.runtime;
  const {
    params,
    attemptStartedAt,
    runAbortController,
    fastModeAutoStartedAtMs,
    fastModeAutoProgressState,
  } = connection;
  const { state, activeTurnItemIds, pendingOpenClawDynamicToolCompletionIds } = turnRuntime;
  type TerminalToolRelease = NonNullable<typeof state.pendingTerminalDynamicToolRelease>;
  type ReceiptRefreshers = { refreshers?: Map<CodexNativeSubagentDeliveryReceipts, () => void> };
  const bindWaitGroup =
    (owner: ReceiptRefreshers, group: NativeWaitGroup) =>
    (tracker: CodexNativeSubagentDeliveryReceipts, refresh: () => void) => {
      if (group.open || group.waits.some((w) => w.state === "pending")) {
        (owner.refreshers ??= new Map()).set(tracker, refresh);
      }
      return group;
    };
  type ModelResponse = ReceiptRefreshers & {
    threadId?: string;
    turnId?: string;
    closed: boolean;
    calls: Map<
      string,
      {
        direct: boolean;
        result?: TerminalToolRelease;
        script?: "running" | "returned";
        wait?: NativeWaitDecision;
        yieldCall?: true;
      }
    >;
    group: NativeWaitGroup;
    scriptWait?: "waiting" | "expired";
    rewritten?: boolean;
  };
  let modelResponse: ModelResponse | undefined;
  const pairedWaits = new Map<
    string,
    { threadId?: string; turnId?: string; decision: NativeWaitDecision }
  >();
  let resumedWait:
    | (ReceiptRefreshers & {
        waits: Map<string, NativeWaitDecision>;
        drained: boolean;
        answered?: boolean;
      })
    | undefined;
  const resumed = resources.state.thread.lifecycle?.action === "resumed";
  const liveInput =
    resumed && resources.state.thread.rolloutPath
      ? openNativeWaitInputWindow({
          appServer: connection.appServer,
          agentDir: connection.agentDir,
          actualHome: resources.state.client.getRuntimeIdentity()?.codexHome,
          threadId: resources.state.thread.threadId,
          rolloutPath: resources.state.thread.rolloutPath,
        }).catch(() => undefined)
      : undefined;
  let lastOutputTokens = 0;
  const settleResumedWait = (observed: boolean) => {
    if (!resumedWait) {
      return;
    }
    const { waits, refreshers } = resumedWait;
    resumedWait = undefined;
    for (const wait of waits.values()) {
      wait.state = observed ? "observed" : "owed";
    }
    for (const refresh of refreshers?.values() ?? []) {
      refresh();
    }
    refreshers?.clear();
  };
  const hasYield = (response: ModelResponse) =>
    [...response.calls.values()].some((call) => call.yieldCall);
  const refreshReceipts = (response: ModelResponse) => {
    for (const refresh of response.refreshers?.values() ?? []) {
      refresh();
    }
  };
  prompt.context.attemptTools.toolState.captureNativeWaitDecisions = (
    threadId,
    turnId,
    waitCallId,
  ) => {
    if (threadId !== resources.state.thread.threadId || turnId !== turnRuntime.turnIdRef.current) {
      return undefined;
    }
    const response = modelResponse;
    const previous = waitCallId ? pairedWaits.get(waitCallId) : undefined;
    if (previous?.threadId === threadId && previous.turnId === turnId) {
      return () => ({ open: false, waits: [previous.decision] });
    }
    if (!response && !lastClosedResponseId && waitCallId && resumed) {
      const pending = (resumedWait ??= {
        waits: new Map<string, NativeWaitDecision>(),
        drained: false,
      });
      pending.drained = false;
      pending.answered = false;
      const decision = pending.waits.get(waitCallId) ?? { state: "pending" };
      pending.waits.set(waitCallId, decision);
      return bindWaitGroup(pending, { open: false, waits: [decision] });
    }
    if (!response || response.threadId !== threadId || response.turnId !== turnId) {
      return undefined;
    }
    const wait = waitCallId ? response.calls.get(waitCallId)?.wait : undefined;
    const group = waitCallId ? (wait ? { open: false, waits: [wait] } : undefined) : response.group;
    return group && bindWaitGroup(response, group);
  };
  const observeTerminalToolInput = async (
    call: CodexDynamicToolCallParams,
    signal: AbortSignal,
  ) => {
    const pending = resumedWait;
    if (!pending || !liveInput || signal.aborted) {
      return;
    }
    const waits = new Set(pending.waits.keys());
    const read = await liveInput;
    const observed = await read?.(call, waits).catch(() => []);
    if (
      !observed?.length ||
      pending !== resumedWait ||
      call.turnId !== turnRuntime.turnIdRef.current ||
      state.completed ||
      acceptedYield ||
      runAbortController.signal.aborted ||
      signal.aborted
    ) {
      return;
    }
    for (const id of observed) {
      const wait = pending.waits.get(id);
      if (wait) {
        wait.state = "observed";
        pending.waits.delete(id);
      }
    }
    for (const refresh of pending.refreshers?.values() ?? []) {
      refresh();
    }
    if (pending.waits.size === 0) {
      resumedWait = undefined;
    }
  };
  const finishWaits = (
    response: ModelResponse,
    decision: "unpaired" | "advanced" | "unobserved",
  ) => {
    response.group.open = false;
    const yieldedCalls = [...response.calls.values()].filter((c) => c.yieldCall);
    const advanced =
      decision === "advanced" &&
      !acceptedYield &&
      !state.completed &&
      !runAbortController.signal.aborted &&
      !response.rewritten &&
      yieldedCalls.length > 0 &&
      yieldedCalls.every(
        (c) => c.result && !(c.result.response.success && c.result.response.terminate),
      );
    for (const [id, call] of response.calls) {
      const wait = call.wait;
      if (wait && wait.state === "pending") {
        wait.state =
          decision === "unpaired" ? "ordinary" : advanced && wait.output ? "observed" : "owed";
        if (wait.state !== "ordinary") {
          pairedWaits.set(id, {
            threadId: response.threadId,
            turnId: response.turnId,
            decision: wait,
          });
        }
      }
    }
    refreshReceipts(response);
    response.refreshers = undefined;
  };
  let refreshDrain: ReturnType<typeof createDeferred<void>> | undefined;
  let refreshStopping = false;
  const settlePluginRuntimeRefresh = async (turnId: string, needsNextStep = false) => {
    if (!checkPluginRuntimeRefreshPending(params.pluginRuntimeRefreshPending, needsNextStep)) {
      return;
    }
    refreshDrain ??= createDeferred<void>();
    state.pluginRuntimeRefreshStop = refreshDrain.promise;
    if (!refreshStopping && pendingOpenClawDynamicToolCompletionIds.size === 0) {
      refreshStopping = true;
      state.pendingTerminalDynamicToolRelease = undefined;
      turnRuntime.steeringQueueRef.current?.cancel();
      void turnRuntime
        .interruptTurn(turnId, { locallyCompleted: true })
        .then(async (confirmed) => {
          if (!confirmed) {
            throw new Error("Plugin reload could not confirm the previous Codex turn stopped.");
          }
          await terminateCodexBackgroundTerminals(
            resourceState.client,
            resourceState.thread.threadId,
            params.oneShotCliRun === true,
            waitForNativeItems,
          );
        })
        .then(refreshDrain.resolve, refreshDrain.reject)
        .finally(turnRuntime.completeTurn);
    }
    await refreshDrain.promise;
  };
  let independentTerminalRelease: TerminalToolRelease | undefined;
  let acceptedYield: TerminalToolRelease | undefined;
  let lastClosedResponseId: string | undefined;
  let terminalSteeringDrainPending = false;
  let collectorResultRecorded = false;
  const resolveAuthoredResponse = () => {
    if (!modelResponse?.closed || modelResponse.calls.size === 0) {
      return undefined;
    }
    const results: TerminalToolRelease[] = [];
    for (const { result } of modelResponse.calls.values()) {
      if (!result?.response.success || result.response.terminate !== true) {
        return undefined;
      }
      results.push(result);
    }
    const payloads = results.flatMap((result) =>
      result.response.toolAuthoredSourceReply ? [result.response.toolAuthoredSourceReply] : [],
    );
    const value =
      results.some(({ response }) => response.finalSourceReplyDelivered) &&
      turnRuntime.steeringQueueRef.current?.hasSubmittedMessages()
        ? independentTerminalRelease
        : results[0];
    return value && payloads.length > 0 ? { value, payloads } : undefined;
  };
  const waitForScriptResult = (release: TerminalToolRelease) => {
    const response = modelResponse;
    if (
      !response ||
      response.scriptWait === "expired" ||
      response.calls.has(release.call.callId) ||
      ![...response.calls.values()].some((call) => call.script === "running")
    ) {
      return false;
    }
    if (!response.scriptWait) {
      response.scriptWait = "waiting";
      setTimeout(() => {
        response.scriptWait = "expired";
        scheduleTerminalDynamicToolReleaseCheck();
      }, SCRIPT_RESULT_WAIT_MS).unref?.();
    }
    return true;
  };
  const scheduleTerminalDynamicToolReleaseCheck = () => {
    if (
      state.terminalDynamicToolReleaseCheckScheduled ||
      terminalSteeringDrainPending ||
      (!state.pendingTerminalDynamicToolRelease &&
        !acceptedYield &&
        !state.currentTurnHadNonTerminalDynamicToolResult &&
        !resolveAuthoredResponse() &&
        !modelResponse?.closed)
    ) {
      return;
    }
    state.terminalDynamicToolReleaseCheckScheduled = true;
    const immediate = setImmediate(() => {
      state.terminalDynamicToolReleaseCheckScheduled = false;
      if (
        modelResponse &&
        (!modelResponse.closed ||
          [...modelResponse.calls.values()].some((call) => call.direct && !call.result))
      ) {
        return;
      }
      if (
        state.pendingTerminalDynamicToolRelease?.response.finalSourceReplyDelivered === true &&
        turnRuntime.steeringQueueRef.current?.hasSubmittedMessages()
      ) {
        state.pendingTerminalDynamicToolRelease = [...(modelResponse?.calls.values() ?? [])].some(
          (call) => call.result?.response.toolAuthoredSourceReply,
        )
          ? undefined
          : independentTerminalRelease;
      }
      const pendingRelease = state.pendingTerminalDynamicToolRelease ?? acceptedYield;
      const deliveredFinal = pendingRelease?.response.finalSourceReplyDelivered === true;
      const authored = deliveredFinal ? undefined : resolveAuthoredResponse();
      if (
        !authored &&
        (deliveredFinal || pendingRelease?.response.success === true) &&
        (deliveredFinal || acceptedYield || !state.currentTurnHadNonTerminalDynamicToolResult) &&
        state.activeAppServerTurnRequests === 0 &&
        pendingOpenClawDynamicToolCompletionIds.size === 0
      ) {
        turnRuntime.steeringQueueRef.current?.sealAdmission();
      }
      if (
        state.activeAppServerTurnRequests > 0 ||
        activeTurnItemIds.size > 0 ||
        pendingOpenClawDynamicToolCompletionIds.size > 0
      ) {
        return;
      }
      const continuing =
        !authored &&
        !deliveredFinal &&
        !acceptedYield &&
        state.currentTurnHadNonTerminalDynamicToolResult;
      if (continuing) {
        state.pendingTerminalDynamicToolRelease = undefined;
        independentTerminalRelease = undefined;
        state.currentTurnHadNonTerminalDynamicToolResult = false;
      }
      if (
        state.completed ||
        state.terminalTurnNotificationQueued ||
        runAbortController.signal.aborted
      ) {
        return;
      }
      const value = continuing ? undefined : (authored?.value ?? pendingRelease);
      if (!value || (!value.response.success && !deliveredFinal)) {
        if (
          !collectorResultRecorded &&
          !state.pluginRuntimeRefreshStop &&
          modelResponse?.closed &&
          modelResponse.calls.size > 0 &&
          modelResponse.turnId
        ) {
          void settlePluginRuntimeRefresh(modelResponse.turnId, true).catch(() => undefined);
        }
        return;
      }
      if (!authored && !acceptedYield && waitForScriptResult(value)) {
        return;
      }
      const steeringDrain = turnRuntime.steeringQueueRef.current?.drainBeforeCancel();
      if (steeringDrain) {
        terminalSteeringDrainPending = true;
        void steeringDrain.then(() => {
          terminalSteeringDrainPending = false;
          scheduleTerminalDynamicToolReleaseCheck();
        });
        return;
      }
      state.pendingTerminalDynamicToolRelease = undefined;
      independentTerminalRelease = undefined;
      if (resources.projectorRef.current) {
        resources.projectorRef.current.locallyReleasedCallId = (acceptedYield ?? value).call.callId;
      }
      if (modelResponse) {
        finishWaits(modelResponse, hasYield(modelResponse) ? "unobserved" : "unpaired");
      }
      acceptedYield = undefined;
      modelResponse = undefined;
      if (authored) {
        prompt.context.attemptTools.toolBridge.telemetry.messagingToolSourceReplyPayloads.push(
          ...authored.payloads,
        );
      }
      trajectoryRecorder?.recordEvent("turn.dynamic_tool_terminal_release", {
        threadId: value.call.threadId,
        turnId: value.call.turnId,
        toolCallId: value.call.callId,
        name: value.call.tool,
        durationMs: value.durationMs,
      });
      embeddedAgentLog.info("codex app-server turn released after terminal dynamic tool result", {
        threadId: value.call.threadId,
        turnId: value.call.turnId,
        toolCallId: value.call.callId,
        tool: value.call.tool,
        durationMs: value.durationMs,
      });
      state.abortCleanup = turnRuntime
        .interruptTurn(value.call.turnId, { locallyCompleted: true })
        .then(() => {});
      turnRuntime.completeTurn();
    });
    immediate.unref?.();
  };
  const recordDynamicToolResult = (result: TerminalToolRelease) => {
    // A recorded structured_output ends the collector run through its tool metadata, not a turn
    // release: interrupting here would orphan the in-flight Codex call items of this response.
    const collector = result.call.tool === "structured_output";
    collectorResultRecorded ||=
      collector && result.response.success && result.response.terminate === true;
    const value = collector
      ? { ...result, response: { ...result.response, terminate: false } }
      : result;
    if (
      value.response.success &&
      value.response.terminate === true &&
      !value.response.finalSourceReplyDelivered &&
      !value.response.toolAuthoredSourceReply
    ) {
      independentTerminalRelease = value;
    }
    if (
      value.call.tool === "sessions_yield" &&
      value.response.success &&
      value.response.terminate &&
      prompt.context.attemptTools.toolState.yieldDetected
    ) {
      acceptedYield = value;
      settleResumedWait(false);
    }
    const modelCall = modelResponse?.calls.get(value.call.callId);
    if (modelCall) {
      modelCall.result = value;
    }
    if (value.response.toolAuthoredSourceReply) {
      if (
        modelCall &&
        !state.pendingTerminalDynamicToolRelease?.response.finalSourceReplyDelivered
      ) {
        state.pendingTerminalDynamicToolRelease = undefined;
      }
      scheduleTerminalDynamicToolReleaseCheck();
      return;
    }
    if (
      value.response.terminate === true &&
      (value.response.success || value.response.finalSourceReplyDelivered)
    ) {
      if (
        value.response.finalSourceReplyDelivered ||
        (!state.pendingTerminalDynamicToolRelease?.response.finalSourceReplyDelivered &&
          ![...(modelResponse?.calls.values() ?? [])].some(
            (call) => call.result?.response.toolAuthoredSourceReply,
          ))
      ) {
        state.pendingTerminalDynamicToolRelease = value;
      }
      scheduleTerminalDynamicToolReleaseCheck();
    } else if (value.response.success && value.response.asyncStarted === true) {
      scheduleTerminalDynamicToolReleaseCheck();
    } else {
      state.currentTurnHadNonTerminalDynamicToolResult = true;
      if (!state.pendingTerminalDynamicToolRelease?.response.finalSourceReplyDelivered) {
        state.pendingTerminalDynamicToolRelease = undefined;
        independentTerminalRelease = undefined;
      }
    }
  };
  const recordModelResponseNotification = (notification: CodexServerNotification) => {
    const notificationParams = notification.params;
    if (!isJsonObject(notificationParams)) {
      return;
    }
    const threadId =
      typeof notificationParams.threadId === "string" ? notificationParams.threadId : undefined;
    const turnId =
      typeof notificationParams.turnId === "string" ? notificationParams.turnId : undefined;
    const terminal =
      notification.method === "turn/completed" && isJsonObject(notificationParams.turn)
        ? notificationParams.turn
        : undefined;
    if (
      resumedWait &&
      terminal &&
      threadId === resources.state.thread.threadId &&
      terminal.id === turnRuntime.turnIdRef.current
    ) {
      settleResumedWait(
        terminal.status === "completed" &&
          !terminal.error &&
          resumedWait.answered === true &&
          !acceptedYield &&
          !state.completed &&
          !state.localCompletionRequested &&
          !runAbortController.signal.aborted,
      );
    }
    if (
      !modelResponse &&
      threadId === resources.state.thread.threadId &&
      turnId === turnRuntime.turnIdRef.current &&
      resumed
    ) {
      if (notification.method === "thread/tokenUsage/updated") {
        const usage = notificationParams.tokenUsage;
        const total =
          isJsonObject(usage) && isJsonObject(usage.total) ? usage.total.outputTokens : undefined;
        if (typeof total === "number" && total > lastOutputTokens) {
          lastOutputTokens = total;
          if (resumedWait) {
            resumedWait.drained = true;
          }
        }
      } else if (
        resumedWait &&
        (notification.method === "item/started" || notification.method === "item/completed")
      ) {
        const item = readCodexNotificationItem(notificationParams);
        if (
          notification.method === "item/completed" &&
          item?.type === "agentMessage" &&
          item.phase !== "commentary" &&
          typeof item.text === "string" &&
          item.text.trim()
        ) {
          resumedWait.answered = true;
        }
        if (item?.type === "contextCompaction" && !resumedWait.answered) {
          settleResumedWait(false);
        } else if (
          item &&
          notification.method === "item/started" &&
          resumedWait.drained &&
          (item.type === "agentMessage" ||
            item.type === "reasoning" ||
            item.type === "dynamicToolCall" ||
            (item.type === "collabAgentToolCall" && item.senderThreadId === threadId))
        ) {
          settleResumedWait(
            !acceptedYield && !state.completed && !runAbortController.signal.aborted,
          );
        }
      }
    }
    if (
      modelResponse &&
      threadId === modelResponse.threadId &&
      turnId === modelResponse.turnId &&
      (notification.method === "item/started" || notification.method === "item/completed") &&
      isJsonObject(notificationParams.item)
    ) {
      const item = notificationParams.item;
      const wait = typeof item.id === "string" ? modelResponse.calls.get(item.id)?.wait : undefined;
      if (
        wait &&
        item.type === "collabAgentToolCall" &&
        item.tool === "wait" &&
        item.senderThreadId === threadId &&
        Array.isArray(item.receiverThreadIds)
      ) {
        if (notification.method === "item/completed") {
          const { receipts } = readCodexNativeSubagentNotification(notification);
          recordNativeWaitResults(wait, receipts);
        } else if (item.receiverThreadIds.length) {
          wait.targets = new Set(
            item.receiverThreadIds.filter((v): v is string => typeof v === "string"),
          );
        }
        refreshReceipts(modelResponse);
      }
    }
    if (
      notification.method === "turn/completed" &&
      modelResponse &&
      modelResponse.threadId === threadId &&
      isJsonObject(notificationParams.turn) &&
      notificationParams.turn.id === modelResponse.turnId
    ) {
      finishWaits(
        modelResponse,
        modelResponse.closed && !hasYield(modelResponse) ? "unpaired" : "unobserved",
      );
    }
    if (
      modelResponse &&
      modelResponse.threadId === threadId &&
      ((notification.method === "rawResponseItem/completed" &&
        isJsonObject(notificationParams.item) &&
        notificationParams.item.type === "compaction") ||
        ((notification.method === "item/started" || notification.method === "item/completed") &&
          isJsonObject(notificationParams.item) &&
          notificationParams.item.type === "contextCompaction"))
    ) {
      modelResponse.rewritten = true;
    }
    if (notification.method === "rawResponse/completed") {
      const responseId = notificationParams.responseId;
      if (typeof responseId !== "string" || !responseId || responseId === lastClosedResponseId) {
        return;
      }
      lastClosedResponseId = responseId;
      if (!modelResponse || modelResponse.closed) {
        if (modelResponse) {
          finishWaits(modelResponse, "unobserved");
        }
        independentTerminalRelease = undefined;
        modelResponse = {
          threadId,
          turnId,
          closed: false,
          calls: new Map(),
          group: { open: true, waits: [] },
        };
      }
      modelResponse.closed = true;
      modelResponse.group.open = false;
      if (!hasYield(modelResponse)) {
        finishWaits(modelResponse, "unpaired");
      } else {
        refreshReceipts(modelResponse);
      }
      scheduleTerminalDynamicToolReleaseCheck();
      return;
    }
    if (
      notification.method !== "rawResponseItem/completed" ||
      !isJsonObject(notificationParams.item)
    ) {
      return;
    }
    const callId = readRawResponseToolCallId(notification);
    const item = notificationParams.item;
    if (item.type === "function_call_output" && typeof item.call_id === "string") {
      const call = modelResponse?.calls.get(item.call_id);
      if (call?.wait && modelResponse?.threadId === threadId && modelResponse?.turnId === turnId) {
        call.wait.output = true;
      }
      return;
    }
    if (item.type === "custom_tool_call_output" && typeof item.call_id === "string") {
      const call = modelResponse?.calls.get(item.call_id);
      if (call?.script) {
        call.script = "returned";
        scheduleTerminalDynamicToolReleaseCheck();
      }
      return;
    }
    const startsModelResponse =
      callId !== undefined ||
      item.type === "reasoning" ||
      (item.type === "message" && item.role === "assistant");
    if (
      !startsModelResponse ||
      (modelResponse?.scriptWait && state.pendingTerminalDynamicToolRelease)
    ) {
      return;
    }
    if (!modelResponse || modelResponse.closed) {
      if (modelResponse) {
        finishWaits(
          modelResponse,
          modelResponse.threadId === threadId && modelResponse.turnId === turnId
            ? "advanced"
            : "unobserved",
        );
      }
      independentTerminalRelease = undefined;
      modelResponse = {
        threadId,
        turnId,
        closed: false,
        calls: new Map(),
        group: { open: true, waits: [] },
      };
    }
    if (callId && !modelResponse.calls.has(callId)) {
      const yieldCall =
        item.type === "function_call" &&
        (item.name === "sessions_yield" || item.name === "openclaw_sessions_yield");
      const wait: NativeWaitDecision | undefined =
        item.type === "function_call" && item.name === "wait_agent"
          ? { state: "pending", targets: readWaitTargets(item.arguments) }
          : undefined;
      if (wait) {
        modelResponse.group.waits.push(wait);
      }
      modelResponse.calls.set(callId, {
        direct: item.namespace === CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
        script: item.type === "custom_tool_call" && item.name === "exec" ? "running" : undefined,
        yieldCall: yieldCall || undefined,
        wait,
      });
    }
  };
  const { emitLifecycleStart, emitLifecycleTerminal, emitExecutionPhaseOnce } =
    createAgentHarnessAttemptLifecycle({
      attempt: params,
      backend: "codex-app-server",
      startedAtMs: attemptStartedAt,
      state,
      emitEvent: (event) => emitCodexAppServerEvent(params, event),
      shouldSuppressTerminal: () =>
        state.pluginRefreshAtCompletion ??
        checkPluginRuntimeRefreshPending(params.pluginRuntimeRefreshPending, false),
    });
  const buildLifecycleTerminalMeta = (input: {
    aborted: boolean;
    timedOut: boolean;
    yielded?: boolean;
  }) => {
    const abortFields = input.aborted
      ? resolveAgentRunAbortLifecycleFields(runAbortController.signal)
      : undefined;
    return buildCodexLifecycleTerminalMeta({
      ...input,
      abortStopReason: abortFields?.stopReason,
    });
  };
  const reportExecutionNotification = (notification: CodexServerNotification) => {
    if (notification.method === "turn/started") {
      emitExecutionPhaseOnce("turn_accepted", { phase: "turn_accepted" });
      return;
    }
    if (notification.method === "item/agentMessage/delta") {
      emitExecutionPhaseOnce("assistant_output_started", { phase: "assistant_output_started" });
      return;
    }
    if (notification.method !== "item/started") {
      return;
    }
    const item = readCodexNotificationItem(notification.params);
    const tool = item ? itemName(item) : undefined;
    if (item && tool) {
      emitExecutionPhaseOnce(`tool:${item.id}`, {
        phase: "tool_execution_started",
        tool,
        itemId: item.id,
      });
    }
  };
  const emitFastModeAutoProgress = async (payload: {
    enabled: boolean;
    elapsedSeconds: number;
    fastAutoOnSeconds?: number;
  }) => {
    const summary = formatFastModeAutoProgressText(payload);
    await emitCodexAppServerEvent(params, {
      stream: "item",
      data: { kind: "status", title: "Fast", phase: "update", summary },
    });
    try {
      await params.onToolResult?.({
        text: summary,
        channelData: { openclawProgressKind: FAST_MODE_AUTO_PROGRESS_KIND },
      });
    } catch (error) {
      embeddedAgentLog.debug("codex app-server fast mode auto progress delivery failed", { error });
    }
  };
  const maybeAnnounceFastModeAutoOff = async () => {
    if (
      params.fastModeAuto !== true ||
      fastModeAutoStartedAtMs === undefined ||
      fastModeAutoProgressState.offAnnounced
    ) {
      return;
    }
    const next = resolveFastModeForElapsed({
      mode: "auto",
      startedAtMs: fastModeAutoStartedAtMs,
      fastAutoOnSeconds: params.fastModeAutoOnSeconds,
    });
    if (next.enabled) {
      return;
    }
    fastModeAutoProgressState.offAnnounced = true;
    await emitFastModeAutoProgress(next);
  };
  const maybeEmitFastModeAutoResetBestEffort = async () => {
    try {
      if (
        params.fastModeAuto !== true ||
        !fastModeAutoProgressState.offAnnounced ||
        fastModeAutoProgressState.resetAnnounced
      ) {
        return;
      }
      fastModeAutoProgressState.resetAnnounced = true;
      await emitFastModeAutoProgress({
        enabled: true,
        elapsedSeconds: 0,
        fastAutoOnSeconds: params.fastModeAutoOnSeconds,
      });
    } catch (error) {
      embeddedAgentLog.warn(
        `codex app-server fast mode auto reset progress failed: ${formatErrorMessage(error)}`,
      );
    }
  };
  return {
    [Symbol.dispose]() {
      prompt.context.attemptTools.toolState.captureNativeWaitDecisions = undefined;
      if (modelResponse) {
        modelResponse.group.open = false;
        for (const wait of modelResponse.group.waits) {
          if (wait.state === "pending") {
            wait.state = "owed";
          }
        }
        modelResponse.refreshers = undefined;
      }
      settleResumedWait(false);
      pairedWaits.clear();
    },
    recordModelResponseNotification,
    observeTerminalToolInput,
    recordDynamicToolResult,
    settlePluginRuntimeRefresh,
    scheduleTerminalDynamicToolReleaseCheck,
    emitLifecycleStart,
    emitLifecycleTerminal,
    buildLifecycleTerminalMeta,
    emitExecutionPhaseOnce,
    reportExecutionNotification,
    maybeAnnounceFastModeAutoOff,
    maybeEmitFastModeAutoResetBestEffort,
  };
}

export type CodexAttemptLifecycleController = ReturnType<
  typeof createCodexAttemptLifecycleController
>;
