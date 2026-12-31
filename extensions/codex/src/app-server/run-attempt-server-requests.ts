import {
  inferToolMetaFromArgs,
  projectAgentToolActivity,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { onInternalDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { handleCodexAppServerApprovalRequest } from "./approval-bridge.js";
import { terminateCodexBackgroundTerminals } from "./attempt-client-cleanup.js";
import { isCodexAppServerApprovalRequest } from "./client.js";
import { shouldAutoApproveCodexAppServerApprovals } from "./config.js";
import { createCodexDynamicToolDiagnostics } from "./dynamic-tool-diagnostics.js";
import {
  handleDynamicToolCallWithTimeout,
  resolveDynamicToolCallTimeoutMs,
  toCodexDynamicToolProgressResponse,
  toCodexDynamicToolProtocolResponse,
} from "./dynamic-tool-execution.js";
import type { CodexDynamicToolRuntimeResponse } from "./dynamic-tool-response-state.js";
import { recordCodexDynamicToolResult } from "./dynamic-tool-result-projection.js";
import { routeCodexAppServerElicitationRequest } from "./elicitation-bridge.js";
import { shouldEmitTranscriptToolProgress } from "./event-projector-tool-progress.js";
import { readCodexDynamicToolCallParams } from "./protocol-validators.js";
import type { JsonValue } from "./protocol.js";
import { readAudioReply } from "./read-audio.js";
import type { CodexAttemptLifecycleController } from "./run-attempt-lifecycle-controller.js";
import { emitCodexAppServerEvent } from "./run-attempt-lifecycle.js";
import type { CodexAttemptNotificationController } from "./run-attempt-notification-controller.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import { toTranscriptToolResult } from "./run-attempt-tools.js";
import type { CodexAttemptTurnState } from "./run-attempt-turn-state.js";
import {
  isCodexCommandBearingToolCall,
  resolveCodexToolProgressDetailMode,
  asCodexToolArguments,
} from "./tool-progress-normalization.js";
import type { CodexAppServerServerRequest, CodexThreadRouteScope } from "./turn-router.js";

const DYNAMIC_TOOL_TERMINAL_DIAGNOSTIC_TYPES = [
  "tool.execution.completed",
  "tool.execution.error",
  "tool.execution.blocked",
] as const;

export function createCodexAttemptServerRequestController(
  resources: StartedCodexAttemptResources,
  turnRuntime: CodexAttemptTurnState,
  lifecycle: CodexAttemptLifecycleController,
  waitForNativeItems: CodexAttemptNotificationController["waitForNativeTerminalItems"],
) {
  const { prompt, state: resourceState, projectorRef, trajectoryRecorder } = resources;
  const { context } = prompt;
  const { runtime, attemptTools } = context;
  const { connection } = runtime;
  const { params, computerUseConfig, runAbortController, appServer, sessionAgentId } = connection;
  const autoApprove = shouldAutoApproveCodexAppServerApprovals(appServer);
  const {
    compactionPlanState,
    toolBridge,
    toolOutcomeOrdinals,
    suppressedDynamicToolOutcomeOrdinals,
    allocateCodexToolOutcomeOrdinal,
  } = attemptTools;
  const {
    state,
    turnIdRef,
    userInputBridgeRef,
    openClawDynamicToolExecutions,
    pendingOpenClawDynamicToolCompletionIds,
    noteProgress,
  } = turnRuntime;
  const {
    emitExecutionPhaseOnce,
    recordDynamicToolResult,
    scheduleTerminalDynamicToolReleaseCheck,
  } = lifecycle;
  const executionDeadlines = new WeakMap<Promise<CodexDynamicToolRuntimeResponse>, number | null>();
  let refreshDrain: ReturnType<typeof createDeferred<void>> | undefined;
  let refreshStopping = false;
  const settlePluginRuntimeRefresh = async (turnId: string) => {
    if (!params.pluginRuntimeRefreshPending?.()) {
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
  const handleServerRequest = async (
    request: CodexAppServerServerRequest,
    scope: CodexThreadRouteScope,
    requestSignal: AbortSignal = new AbortController().signal,
    setExecutionTimeoutMs?: (timeoutMs: number | null) => void,
  ) => {
    const signal = AbortSignal.any([runAbortController.signal, requestSignal]);
    const turnId = turnIdRef.current;
    const projector = projectorRef.current;
    let requestCountsAsTurnActivity = false;
    const markCurrentTurnRequestProgress = () => {
      state.activeAppServerTurnRequests += 1;
      requestCountsAsTurnActivity = true;
      noteProgress(`request:${request.method}:start`);
    };
    try {
      if (!turnId) {
        return undefined;
      }
      if (request.method === "mcpServer/elicitation/request") {
        if (!scope.turnId || scope.turnId === turnId) {
          markCurrentTurnRequestProgress();
        }
        const approvalResult = await routeCodexAppServerElicitationRequest({
          requestParams: request.params,
          paramsForRun: params,
          threadId: resourceState.thread.threadId,
          turnId,
          autoApproveMcpTools: autoApprove,
          projectedMcpServers: runtime.bundleMcpThreadConfig.configPatch?.mcp_servers,
          getActiveMcpToolCall: (serverName) => projector?.getActiveMcpToolCall(serverName),
          pluginAppPolicyContext: resourceState.thread.pluginAppPolicyContext,
          ...(computerUseConfig.enabled
            ? { computerUseMcpServerName: computerUseConfig.mcpServerName }
            : {}),
          signal,
        });
        if (approvalResult.kind === "handled") {
          return approvalResult.response;
        }
        return await userInputBridgeRef.current?.handleElicitationRequest(request, signal);
      }
      if (request.method === "item/tool/requestUserInput") {
        if (scope.turnId === turnId) {
          markCurrentTurnRequestProgress();
        }
        return await userInputBridgeRef.current?.handleRequest(request, signal);
      }
      if (request.method !== "item/tool/call") {
        if (isCodexAppServerApprovalRequest(request.method)) {
          if (scope.turnId === turnId) {
            markCurrentTurnRequestProgress();
          }
          return await handleCodexAppServerApprovalRequest({
            method: request.method,
            requestParams: request.params,
            paramsForRun: params,
            threadId: resourceState.thread.threadId,
            turnId,
            defaultCwd: resourceState.codexExecutionCwd,
            nativeHookRelay: resourceState.nativeHookRelay,
            autoApprove,
            signal,
            onNativeToolFailureDisposition: (itemId, disposition, approvalKind) =>
              projector?.recordNativeToolApprovalFailure(itemId, disposition, approvalKind),
          });
        }
        return undefined;
      }
      const call = readCodexDynamicToolCallParams(request.params);
      if (!call || call.threadId !== resourceState.thread.threadId || call.turnId !== turnId) {
        return undefined;
      }
      const replayedExecution = openClawDynamicToolExecutions.get(call);
      if (replayedExecution) {
        const deadline = executionDeadlines.get(replayedExecution);
        if (deadline !== undefined) {
          setExecutionTimeoutMs?.(
            deadline === null ? null : Math.max(1, deadline - performance.now()),
          );
        }
        markCurrentTurnRequestProgress();
        const response = await replayedExecution;
        await settlePluginRuntimeRefresh(turnId);
        return toCodexDynamicToolProtocolResponse(response) as JsonValue;
      }
      const toolCallOrdinal = allocateCodexToolOutcomeOrdinal?.(call.callId);
      markCurrentTurnRequestProgress();
      pendingOpenClawDynamicToolCompletionIds.add(call.callId);
      trajectoryRecorder?.recordEvent("tool.call", {
        threadId: call.threadId,
        turnId: call.turnId,
        toolCallId: call.callId,
        name: call.tool,
        arguments: call.arguments,
      });
      const hideFromChannelProgress = toolBridge.hideFromChannelProgressForTool(call.tool);
      projector?.recordDynamicToolCall({
        callId: call.callId,
        namespace: call.namespace,
        tool: call.tool,
        arguments: call.arguments,
        hideFromChannelProgress,
      });
      emitExecutionPhaseOnce(`tool:${call.callId}`, {
        phase: "tool_execution_started",
        tool: call.tool,
        toolCallId: call.callId,
      });
      const toolMeta = inferToolMetaFromArgs(call.tool, call.arguments, {
        detailMode: resolveCodexToolProgressDetailMode(params.toolProgressDetail),
      });
      const toolArgs = asCodexToolArguments(call.arguments);
      const commandBearing = isCodexCommandBearingToolCall(call.tool, toolArgs);
      const shouldEmitDynamicToolProgress =
        shouldEmitTranscriptToolProgress(call.tool) && hideFromChannelProgress !== true;
      if (shouldEmitDynamicToolProgress) {
        const activity = projectAgentToolActivity({
          toolCallId: call.callId,
          name: call.tool,
          phase: "start",
          args: toolArgs,
          meta: toolMeta,
        });
        void emitCodexAppServerEvent(params, { stream: "item", data: activity });
        void emitCodexAppServerEvent(params, {
          stream: "tool",
          data: {
            phase: "start",
            name: call.tool,
            itemId: call.callId,
            toolCallId: call.callId,
            ...(toolMeta ? { meta: toolMeta } : {}),
            ...(toolArgs ? { args: toolArgs } : {}),
            ...(commandBearing ? { commandBearing: true } : {}),
          },
        });
      }
      const dynamicToolTimeoutMs = resolveDynamicToolCallTimeoutMs({
        call,
        config: params.config,
        toolBridge,
        parentTimeoutMs: params.timeoutMs,
      });
      const executionDeadline =
        dynamicToolTimeoutMs === null ? null : performance.now() + dynamicToolTimeoutMs;
      setExecutionTimeoutMs?.(dynamicToolTimeoutMs);
      const toolStartedAt = Date.now();
      const diagnostics = createCodexDynamicToolDiagnostics({
        call,
        agentId: sessionAgentId,
        runId: params.runId,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
      });
      let terminalDiagnosticObserved = false;
      const unsubscribeToolDiagnosticObserver = onInternalDiagnosticEvent(
        (event) => {
          if (diagnostics.matchesTerminal(event)) {
            terminalDiagnosticObserved = true;
          }
        },
        { include: DYNAMIC_TOOL_TERMINAL_DIAGNOSTIC_TYPES },
      );
      try {
        const { execution } = openClawDynamicToolExecutions.claim(call, async () => {
          await projector?.transcriptCheckpoint.flush();
          if (call.tool === "sessions_yield") {
            await lifecycle.observeTerminalToolInput(call, signal);
          }
          diagnostics.started();
          const response = await handleDynamicToolCallWithTimeout({
            call,
            toolBridge,
            signal,
            timeoutMs: dynamicToolTimeoutMs,
            toolMeta,
            toolCallOrdinal,
            onAgentToolResult: params.onAgentToolResult,
            observeToolTerminal: params.observeToolTerminal,
            onFallbackSelected: () => {
              if (toolCallOrdinal !== undefined) {
                suppressedDynamicToolOutcomeOrdinals.add(toolCallOrdinal);
              }
            },
            onTimeout: () => {
              trajectoryRecorder?.recordEvent("tool.timeout", {
                threadId: call.threadId,
                turnId: call.turnId,
                toolCallId: call.callId,
                name: call.tool,
                timeoutMs: dynamicToolTimeoutMs,
              });
            },
          });
          if (
            call.tool !== "sessions_yield" &&
            call.tool !== "structured_output" &&
            response.terminate === true &&
            (response.success || response.finalSourceReplyDelivered)
          ) {
            await lifecycle.observeTerminalToolInput(call, signal);
          }
          recordCodexDynamicToolResult(
            projector,
            call,
            response,
            toCodexDynamicToolProtocolResponse(response),
          );
          await projector?.transcriptCheckpoint.flush();
          return response;
        });
        executionDeadlines.set(execution, executionDeadline);
        const response = await execution;
        const protocolResponse = toCodexDynamicToolProtocolResponse(response);
        if (!protocolResponse.success && toolCallOrdinal !== undefined) {
          suppressedDynamicToolOutcomeOrdinals.add(toolCallOrdinal);
          params.onToolOutcome?.({
            toolName: call.tool,
            toolCallOrdinal,
            terminalPresentation: undefined,
            presentationOnly: true,
          });
        }
        const toolDurationMs = Math.max(0, Date.now() - toolStartedAt);
        trajectoryRecorder?.recordEvent("tool.result", {
          threadId: call.threadId,
          turnId: call.turnId,
          toolCallId: call.callId,
          name: call.tool,
          success: protocolResponse.success,
          contentItems: protocolResponse.contentItems,
        });
        if (protocolResponse.success && call.tool === "progress_card") {
          const progressCardInput = response.executedArguments ?? call.arguments;
          await projector?.recordDynamicProgressCardUpdate(progressCardInput);
          compactionPlanState.recordProgressCardInput(progressCardInput);
        }
        if (shouldEmitDynamicToolProgress) {
          const progressResponse = toCodexDynamicToolProgressResponse(
            response,
            protocolResponse,
            call.tool,
          );
          const activity = projectAgentToolActivity({
            toolCallId: call.callId,
            name: call.tool,
            phase: "result",
            args: response.executedArguments ?? call.arguments,
            result: toTranscriptToolResult(progressResponse),
            isError: !protocolResponse.success,
          });
          void emitCodexAppServerEvent(params, {
            stream: "tool",
            data: {
              phase: "result",
              name: call.tool,
              itemId: call.callId,
              toolCallId: call.callId,
              ...(toolMeta ? { meta: toolMeta } : {}),
              ...(commandBearing ? { commandBearing: true } : {}),
              isError: !protocolResponse.success,
              result: toTranscriptToolResult(progressResponse),
            },
          });
          void emitCodexAppServerEvent(params, { stream: "item", data: activity });
        }
        if (!terminalDiagnosticObserved && !diagnostics.hasPendingTerminal()) {
          diagnostics.terminal(response, toolDurationMs);
        }
        pendingOpenClawDynamicToolCompletionIds.delete(call.callId);
        if (params.pluginRuntimeRefreshPending?.()) {
          await settlePluginRuntimeRefresh(turnId);
        } else {
          recordDynamicToolResult({ call, response, durationMs: toolDurationMs });
        }
        const audio = await toolBridge.readAudio?.consume(response, {
          signal,
          id: request.id,
          maxFrameBytes: resourceState.client.maxFrameBytes,
        });
        return audio ? readAudioReply(response, audio) : (protocolResponse as JsonValue);
      } catch (error) {
        pendingOpenClawDynamicToolCompletionIds.delete(call.callId);
        recordDynamicToolResult({
          call,
          response: { contentItems: [], success: false },
          durationMs: Math.max(0, Date.now() - toolStartedAt),
        });
        if (!terminalDiagnosticObserved && !diagnostics.hasPendingTerminal()) {
          diagnostics.error(Math.max(0, Date.now() - toolStartedAt));
        }
        await settlePluginRuntimeRefresh(turnId);
        throw error;
      } finally {
        toolOutcomeOrdinals.delete(call.callId);
        unsubscribeToolDiagnosticObserver();
      }
    } finally {
      if (requestCountsAsTurnActivity) {
        state.activeAppServerTurnRequests -= 1;
        noteProgress(`request:${request.method}:response`);
        scheduleTerminalDynamicToolReleaseCheck();
      }
    }
  };
  return { handleServerRequest };
}
