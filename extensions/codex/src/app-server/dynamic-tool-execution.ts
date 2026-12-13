import {
  embeddedAgentLog,
  formatToolExecutionErrorMessage,
  normalizeQuestionTimeoutSeconds,
  resolveToolExecutionErrorKind,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  copyInternalToolResultState,
  readAutomationToolCreation,
  runWithAsyncWorkResources,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  addSafeTimeoutDelayGraceMs,
  addTimerTimeoutGraceMs,
  asFiniteNumberInRange,
  floorPositiveFiniteNumber as readPositiveFiniteTimeoutMs,
  parseStrictNonNegativeInteger,
  MAX_TIMER_TIMEOUT_MS,
} from "openclaw/plugin-sdk/number-runtime";
import { truncateWithMarker } from "openclaw/plugin-sdk/string-normalization-runtime";
import {
  createFailedDynamicToolResponse,
  failedToolResult,
  type CodexDynamicToolRuntimeResponse,
} from "./dynamic-tool-response-state.js";
import type { CodexDynamicToolBridge } from "./dynamic-tools.js";
import {
  isJsonObject,
  type CodexDynamicToolCallParams,
  type CodexDynamicToolCallResponse,
  type CodexDynamicToolDiagnosticTerminalReason,
  type JsonValue,
} from "./protocol.js";
import { resolveCodexToolAbortTerminalReason } from "./tool-abort-terminal-reason.js";

const CODEX_DYNAMIC_TOOL_TIMEOUT_MS = 90_000;
const CODEX_DYNAMIC_TOOL_MAX_TIMEOUT_MS = 600_000;
// timeoutSeconds is an inner tool budget. Keep enough outer-watchdog headroom
// for bounded setup RPCs and the tool's structured timeout result to complete.
const CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS = 30_000;
const CODEX_DYNAMIC_IMAGE_GENERATION_TOOL_TIMEOUT_MS = 120_000;
const CODEX_DYNAMIC_COMPUTER_GATEWAY_TIMEOUT_MS = 30_000;
const CODEX_DYNAMIC_COMPUTER_COMPLETION_GRACE_MS = 30_000;
const CODEX_DYNAMIC_IMAGE_TOOL_TIMEOUT_MS = 60_000;
const CODEX_DYNAMIC_MESSAGE_TOOL_TIMEOUT_MS = 600_000;
/** Outer default for collector waits: full swarm budget plus completion grace. */
const CODEX_DYNAMIC_AGENTS_WAIT_TOOL_TIMEOUT_MS =
  CODEX_DYNAMIC_TOOL_MAX_TIMEOUT_MS + CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS;
const LOG_FIELD_MAX_LENGTH = 160;

type DynamicToolTimeoutDetails = {
  responseMessage: string;
  consoleMessage: string;
  meta: Record<string, unknown>;
};

function normalizeLogField(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value
    .replaceAll(String.fromCharCode(27), " ")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("\t", " ")
    .trim();
  if (!normalized) {
    return undefined;
  }
  return truncateWithMarker(normalized, LOG_FIELD_MAX_LENGTH, {
    marker: "...",
    reserve: 3,
    trimEnd: false,
  });
}

function readNumericTimeoutMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }
  if (typeof value === "string") {
    const parsed = parseStrictNonNegativeInteger(value);
    return parsed === undefined ? undefined : Math.max(0, parsed);
  }
  return undefined;
}

function formatDynamicToolTimeoutDetails(params: {
  call: CodexDynamicToolCallParams;
  timeoutMs: number;
}): DynamicToolTimeoutDetails {
  const tool = normalizeLogField(params.call.tool) ?? "unknown";
  const baseMeta: Record<string, unknown> = {
    tool: params.call.tool,
    toolCallId: params.call.callId,
    threadId: params.call.threadId,
    turnId: params.call.turnId,
    timeoutMs: params.timeoutMs,
    timeoutKind: "codex_dynamic_tool_rpc",
  };

  if (tool !== "process" || !isJsonObject(params.call.arguments)) {
    return {
      responseMessage: `OpenClaw dynamic tool call timed out after ${params.timeoutMs}ms while running tool ${tool}.`,
      consoleMessage: `codex dynamic tool timeout: tool=${tool} toolTimeoutMs=${params.timeoutMs}; per-tool-call watchdog, not session idle`,
      meta: baseMeta,
    };
  }

  const action = normalizeLogField(params.call.arguments.action);
  const sessionId = normalizeLogField(params.call.arguments.sessionId);
  const requestedTimeoutMs = readNumericTimeoutMs(params.call.arguments.timeout);
  const actionPart = action ? ` action=${action}` : "";
  const sessionPart = sessionId ? ` sessionId=${sessionId}` : "";
  const requestedPart =
    requestedTimeoutMs === undefined ? "" : ` requestedWaitMs=${requestedTimeoutMs}`;
  const retryHint =
    action === "poll"
      ? "; repeated lines usually mean process-poll retry churn, not model progress"
      : "";
  const responseTarget =
    action || sessionId
      ? ` while waiting for process${actionPart}${sessionPart}`
      : " while waiting for the process tool";

  return {
    responseMessage: `OpenClaw dynamic tool call timed out after ${params.timeoutMs}ms${responseTarget}. This is a tool RPC timeout, not a session idle timeout.`,
    consoleMessage: `codex process tool timeout:${actionPart}${sessionPart} toolTimeoutMs=${params.timeoutMs}${requestedPart}; per-tool-call watchdog, not session idle${retryHint}`,
    meta: {
      ...baseMeta,
      processAction: action,
      processSessionId: sessionId,
      processRequestedTimeoutMs: requestedTimeoutMs,
    },
  };
}

/**
 * Runs a dynamic tool call with run-abort and the budget prepared by
 * resolveDynamicToolCallTimeoutMs, preserving tool-specific completion grace.
 */
type DynamicToolCallExecutionParams = {
  call: CodexDynamicToolCallParams;
  toolBridge: Pick<CodexDynamicToolBridge, "handleToolCall" | "consumeToolExecutionSnapshot"> &
    Partial<Pick<CodexDynamicToolBridge, "sideEffectOwnerKeyForTool">>;
  signal: AbortSignal;
  /** Null retains an admitted unlimited parent wait, still subject to cancellation. */
  timeoutMs: number | null;
  toolMeta?: string;
  toolCallOrdinal?: number;
  onAgentToolResult?: EmbeddedRunAttemptParams["onAgentToolResult"];
  onFallbackSelected?: () => void;
  onTimeout?: () => void;
  observeToolTerminal?: EmbeddedRunAttemptParams["observeToolTerminal"];
};

export async function handleDynamicToolCallWithTimeout(
  params: DynamicToolCallExecutionParams,
): Promise<CodexDynamicToolRuntimeResponse> {
  return await runWithAsyncWorkResources(async (onAcquired) => {
    // Timeout or run abort can win while a tool ignores cancellation. Keep the
    // private observer terminal result exactly once across those competing paths.
    let didNotifyAgentToolResult = false;
    const conservativeRaceResponses = new WeakSet<CodexDynamicToolRuntimeResponse>();
    const finalizeTerminal = (response: CodexDynamicToolRuntimeResponse) => {
      const executionSnapshot = params.toolBridge.consumeToolExecutionSnapshot?.(
        params.call.callId,
      );
      const ownerKey = params.toolBridge.sideEffectOwnerKeyForTool?.(params.call.tool);
      // The host observer owns active wrapper state. A bridge snapshot is only needed
      // after that wrapper settles while result post-processing remains pending.
      const observedExecutionStarted =
        executionSnapshot?.executionStarted ??
        (conservativeRaceResponses.has(response) ? undefined : response.executionStarted);
      const terminalResolution = params.observeToolTerminal?.({
        toolCallId: params.call.callId,
        toolName: params.call.tool,
        result: copyInternalToolResultState(response, {
          ...response,
          details: response.transcriptDetails,
        }),
        arguments:
          response.executedArguments ??
          executionSnapshot?.executedArguments ??
          params.call.arguments,
        ...(params.toolMeta ? { meta: params.toolMeta } : {}),
        ...(ownerKey ? { ownerMutation: { ownerKey } } : {}),
        replaySafe: ownerKey ? false : response.replaySafe,
        ...(observedExecutionStarted !== undefined
          ? { executionStarted: observedExecutionStarted }
          : {}),
        outcome: response.success ? "success" : "failure",
        ...(!response.success
          ? {
              failure: {
                error: readDynamicToolResponseText(response),
                ...(response.unknownTool ? { unknownTool: true as const } : {}),
              },
            }
          : {}),
      });
      if (terminalResolution) {
        response.terminalResolution = terminalResolution;
        response.executionStarted = terminalResolution.executionStarted;
        response.executedArguments =
          terminalResolution.executedArguments ?? response.executedArguments;
        response.sideEffectEvidence = terminalResolution.sideEffectEvidence || undefined;
      }
      return response;
    };
    // The host observer replaces these conservative facts with exact boundary evidence.
    // Direct/older callers without one must still treat a raced terminal as dispatched.
    const createFailedAfterPossibleDispatch = (
      message: string,
      terminalReason: CodexDynamicToolDiagnosticTerminalReason,
    ) => {
      const response = createFailedDynamicToolResponse(message, {
        executionStarted: true,
        sideEffectEvidence: true,
        terminalReason,
      });
      conservativeRaceResponses.add(response);
      return response;
    };
    const notifyAgentToolResult = (
      event: Parameters<NonNullable<EmbeddedRunAttemptParams["onAgentToolResult"]>>[0],
    ) => {
      if (didNotifyAgentToolResult) {
        return;
      }
      didNotifyAgentToolResult = true;
      try {
        params.onAgentToolResult?.(event);
      } catch (error) {
        const message = formatToolExecutionErrorMessage(error, "Unknown error");
        embeddedAgentLog.warn(
          `onAgentToolResult handler failed: tool=${params.call.tool} error=${message}`,
        );
      }
    };
    const notifyFailedToolResult = (
      message: string,
      terminalReason: "failed" | "cancelled" | "timed_out" = "failed",
    ) => {
      notifyAgentToolResult({
        toolName: params.call.tool,
        result: failedToolResult(message, terminalReason),
        isError: true,
      });
    };
    if (params.signal.aborted) {
      const message = "OpenClaw dynamic tool call aborted before execution.";
      const terminalReason = resolveCodexToolAbortTerminalReason(params.signal);
      params.onFallbackSelected?.();
      notifyFailedToolResult(message, terminalReason);
      return finalizeTerminal(
        createFailedDynamicToolResponse(message, {
          executionStarted: false,
          terminalReason,
        }),
      );
    }

    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let toolCallSettled = false;
    let completedSuccessfully = false;
    let operationReleased = false;
    const cancellation = createDeferred<CodexDynamicToolRuntimeResponse>();
    const abortFromRun = () => {
      const message = "OpenClaw dynamic tool call aborted.";
      const terminalReason = resolveCodexToolAbortTerminalReason(params.signal);
      controller.abort(params.signal.reason ?? new Error(message));
      // Accepted queued admission can retain cancellation after the tool result;
      // cancellation must not publish a second outcome for that completed call.
      if (toolCallSettled) {
        return;
      }
      params.onFallbackSelected?.();
      notifyFailedToolResult(message, terminalReason);
      cancellation.resolve(createFailedAfterPossibleDispatch(message, terminalReason));
    };
    const releaseOperation = () => {
      if (operationReleased) {
        return;
      }
      operationReleased = true;
      params.signal.removeEventListener("abort", abortFromRun);
      if (!controller.signal.aborted) {
        const stackTraceLimit = Error.stackTraceLimit;
        Error.stackTraceLimit = 0;
        const reason = new Error("OpenClaw dynamic tool call finished.");
        Error.stackTraceLimit = stackTraceLimit;
        controller.abort(reason);
      }
    };
    // The same signal stays live only through host-owned tracked admission work.
    // No permission is transferred: run/scope/expiry guards still revalidate it.
    onAcquired({ release: releaseOperation, releaseBeforeResultWhenIdle: true });
    const { timeoutMs } = params;
    if (timeoutMs !== null) {
      timeout = setTimeout(() => {
        timedOut = true;
        const timeoutDetails = formatDynamicToolTimeoutDetails({ call: params.call, timeoutMs });
        params.onFallbackSelected?.();
        controller.abort(new Error(timeoutDetails.responseMessage));
        params.onTimeout?.();
        embeddedAgentLog.warn("codex dynamic tool call timed out", {
          ...timeoutDetails.meta,
          consoleMessage: timeoutDetails.consoleMessage,
        });
        notifyFailedToolResult(timeoutDetails.responseMessage, "timed_out");
        cancellation.resolve(
          createFailedAfterPossibleDispatch(timeoutDetails.responseMessage, "timed_out"),
        );
      }, timeoutMs);
      timeout.unref?.();
    }

    try {
      params.signal.addEventListener("abort", abortFromRun, { once: true });
      if (params.signal.aborted) {
        abortFromRun();
      }
      const response = await Promise.race([
        params.toolBridge.handleToolCall(params.call, {
          signal: controller.signal,
          onAgentToolResult: notifyAgentToolResult,
          toolCallOrdinal: params.toolCallOrdinal,
          retainExecutionSnapshot: true,
        }),
        cancellation.promise,
      ]);
      if (!response.success && !didNotifyAgentToolResult) {
        notifyFailedToolResult(
          readDynamicToolResponseText(response),
          response.diagnosticTerminalReason ?? "failed",
        );
      }
      const terminal = finalizeTerminal(response);
      completedSuccessfully = terminal.success;
      return terminal;
    } catch (error) {
      const terminalReason = params.signal.aborted
        ? resolveCodexToolAbortTerminalReason(params.signal)
        : resolveToolExecutionErrorKind(error);
      const message = formatToolExecutionErrorMessage(error, "OpenClaw dynamic tool call failed.");
      notifyFailedToolResult(message, terminalReason);
      return finalizeTerminal(createFailedAfterPossibleDispatch(message, terminalReason));
    } finally {
      clearTimeout(timeout);
      toolCallSettled = true;
      if (!completedSuccessfully || timedOut || controller.signal.aborted) {
        // Failure/cancellation does not retain an operation merely because its
        // accepted continuation has not observed the authority failure yet.
        releaseOperation();
      }
    }
  });
}

function readDynamicToolResponseText(response: CodexDynamicToolCallResponse): string {
  const text = response.contentItems
    .flatMap((item) =>
      item.type === "inputText" && typeof item.text === "string" ? [item.text] : [],
    )
    .join("\n")
    .trim();
  return text || "OpenClaw dynamic tool call failed.";
}

/** Strips OpenClaw-only metadata before sending a dynamic tool response to Codex. */
export function toCodexDynamicToolProtocolResponse(
  response: CodexDynamicToolRuntimeResponse,
): CodexDynamicToolCallResponse {
  return {
    contentItems: response.contentItems,
    success: response.success,
  };
}

export function toCodexDynamicToolProgressResponse(
  response: CodexDynamicToolRuntimeResponse,
  protocolResponse: CodexDynamicToolCallResponse,
  toolName: string,
) {
  const transcriptDetails = isJsonObject(response.transcriptDetails)
    ? response.transcriptDetails
    : undefined;
  const mcpAppPreview = isJsonObject(transcriptDetails?.mcpAppPreview)
    ? transcriptDetails.mcpAppPreview
    : undefined;
  const automationCreation =
    protocolResponse.success && !response.asyncStarted
      ? readAutomationToolCreation(toolName, transcriptDetails)
      : undefined;
  if (response.asyncStarted !== true && !mcpAppPreview && !automationCreation) {
    return protocolResponse;
  }
  return {
    ...protocolResponse,
    details: {
      ...(mcpAppPreview ? { mcpAppPreview } : {}),
      ...(response.asyncStarted ? { async: true, status: "started" } : {}),
      ...(automationCreation ? { automationCreation } : {}),
    },
  };
}

export function resolveDynamicToolCallTimeoutMs(params: {
  call: CodexDynamicToolCallParams;
  config: EmbeddedRunAttemptParams["config"];
  toolBridge?: Pick<CodexDynamicToolBridge, "availableTools">;
  parentTimeoutMs?: number;
}): number | null {
  if (params.call.tool === "autoreview" && params.parentTimeoutMs !== undefined) {
    // The canonical helper plans passes after preparation. The admitted parent
    // owns their total lifetime; its original deadline and abort signal stay live.
    return params.parentTimeoutMs >= MAX_TIMER_TIMEOUT_MS
      ? null
      : addSafeTimeoutDelayGraceMs(
          params.parentTimeoutMs,
          CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS,
        );
  }
  const args = isJsonObject(params.call.arguments) ? params.call.arguments : undefined;
  const executionTimeoutMs = params.toolBridge?.availableTools
    .find((tool) => tool.name === params.call.tool)
    ?.getExecutionTimeoutMs?.(params.call.arguments);
  if (executionTimeoutMs !== undefined) {
    // The tool owns its operation budget, including any operator approval wait.
    return addSafeTimeoutDelayGraceMs(
      executionTimeoutMs,
      CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS,
    );
  }
  if (
    params.call.tool === "openclaw" ||
    params.call.tool === "ask_user" ||
    (params.call.tool === "secrets" && args?.action === "request")
  ) {
    try {
      // Human entry owns a validated wait longer than ordinary tool execution.
      // OpenClaw delegation uses that default for its ten-minute approval plus
      // staging/application; it has no model-authored timeout override.
      const timeoutSeconds = params.call.tool === "openclaw" ? undefined : args?.timeoutSeconds;
      return (
        normalizeQuestionTimeoutSeconds(timeoutSeconds) * 1_000 +
        CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS
      );
    } catch {
      // Invalid input still reaches the tool's validation under the ordinary watchdog.
      return CODEX_DYNAMIC_TOOL_TIMEOUT_MS;
    }
  }
  if (params.call.tool === "computer") {
    return clampDynamicToolTimeoutMs(readComputerToolTimeoutMs(params.call.arguments));
  }
  // The browser tool's `timeoutMs` is its own navigation or action wait, and its
  // request adds transport slack. The watchdog must let that wait return its result.
  const browserTimeoutMs =
    params.call.tool === "browser" ? readPositiveFiniteTimeoutMs(args?.timeoutMs) : undefined;
  if (browserTimeoutMs !== undefined) {
    return clampDynamicToolTimeoutMs(
      browserTimeoutMs + CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS,
    );
  }
  // The message tool's `timeoutMs` is a Gateway transport budget. Its outer
  // watchdog must also cover bounded same-key reconciliation after that timer.
  if (params.call.tool === "message") {
    return CODEX_DYNAMIC_MESSAGE_TOOL_TIMEOUT_MS;
  }
  // Collector waits need the full swarm budget plus grace for their structured timeout.
  const isCollectorWait = params.call.tool === "agents_wait";
  return clampDynamicToolTimeoutMs(
    readDynamicToolCallTimeoutMs(params.call.arguments) ??
      readConfiguredDynamicToolTimeoutMs(params.call.tool, params.config) ??
      (isCollectorWait ? CODEX_DYNAMIC_AGENTS_WAIT_TOOL_TIMEOUT_MS : CODEX_DYNAMIC_TOOL_TIMEOUT_MS),
    isCollectorWait ? CODEX_DYNAMIC_AGENTS_WAIT_TOOL_TIMEOUT_MS : CODEX_DYNAMIC_TOOL_MAX_TIMEOUT_MS,
  );
}

/** Transport guard stays outside the handler's bounded tool wait and completion grace. */
export function resolveDynamicToolServerRequestTimeoutMs(
  call?: CodexDynamicToolCallParams,
): number {
  return (
    Math.max(
      CODEX_DYNAMIC_TOOL_MAX_TIMEOUT_MS + CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS,
      call ? (resolveDynamicToolCallTimeoutMs({ call, config: undefined }) ?? 0) : 0,
    ) + CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS
  );
}

function readComputerToolTimeoutMs(value: JsonValue | undefined): number {
  const args = isJsonObject(value) ? value : undefined;
  const action = typeof args?.action === "string" ? args.action : undefined;
  const gatewayTimeoutMs =
    readPositiveFiniteTimeoutMs(args?.timeoutMs) ?? CODEX_DYNAMIC_COMPUTER_GATEWAY_TIMEOUT_MS;
  // Node discovery can make two calls when it falls back from node.list to the
  // legacy pairing list. Screenshot/wait then capture once; input also acts.
  const gatewayCallCount = action === "screenshot" || action === "wait" ? 3 : 4;
  const durationMs =
    action === "wait" || action === "hold_key"
      ? Math.max(0, Number(args?.duration) || 0) * 1000
      : 0;
  // `timeoutMs` is a per-Gateway-call transport budget, not the whole dynamic
  // tool deadline. Computer use can resolve a node, perform/wait, then capture.
  return (
    durationMs + gatewayCallCount * gatewayTimeoutMs + CODEX_DYNAMIC_COMPUTER_COMPLETION_GRACE_MS
  );
}

function readDynamicToolCallTimeoutMs(value: JsonValue | undefined): number | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const timeoutMs = readPositiveFiniteTimeoutMs(value.timeoutMs);
  if (timeoutMs !== undefined) {
    return timeoutMs;
  }
  const timeoutSecondsMs = readDynamicToolTimeoutSecondsAsMs(value.timeoutSeconds);
  return timeoutSecondsMs === undefined
    ? undefined
    : addTimerTimeoutGraceMs(timeoutSecondsMs, CODEX_DYNAMIC_TOOL_TIMEOUT_SECONDS_GRACE_MS);
}

function readConfiguredDynamicToolTimeoutMs(
  toolName: string,
  config: EmbeddedRunAttemptParams["config"],
): number | undefined {
  if (toolName === "image_generate") {
    const imageModel = config?.agents?.defaults?.mediaModels?.image;
    if (!imageModel || typeof imageModel !== "object") {
      return CODEX_DYNAMIC_IMAGE_GENERATION_TOOL_TIMEOUT_MS;
    }
    return (
      readPositiveFiniteTimeoutMs(imageModel.timeoutMs) ??
      CODEX_DYNAMIC_IMAGE_GENERATION_TOOL_TIMEOUT_MS
    );
  }

  if (toolName === "view_image") {
    const candidates = (config?.tools?.media?.models ?? []).filter(
      (entry) => !entry.capabilities || entry.capabilities.includes("image"),
    );
    const capabilityTimeoutMs = readTimeoutSecondsAsMs(config?.tools?.media?.image?.timeoutSeconds);
    return Math.max(
      capabilityTimeoutMs ?? CODEX_DYNAMIC_IMAGE_TOOL_TIMEOUT_MS,
      ...candidates.map(
        (entry) =>
          readTimeoutSecondsAsMs(entry.timeoutSeconds) ??
          capabilityTimeoutMs ??
          CODEX_DYNAMIC_IMAGE_TOOL_TIMEOUT_MS,
      ),
    );
  }

  return undefined;
}

function readTimeoutSecondsAsMs(value: unknown): number | undefined {
  const seconds = readPositiveFiniteTimeoutMs(value);
  return seconds === undefined ? undefined : seconds * 1000;
}

function readDynamicToolTimeoutSecondsAsMs(value: unknown): number | undefined {
  // Model-facing timeoutSeconds schemas use integers. Reject malformed
  // fractions instead of silently shortening the caller's budget.
  const seconds = asFiniteNumberInRange(value, { min: 1 });
  return seconds !== undefined && Number.isInteger(seconds) ? seconds * 1000 : undefined;
}

function clampDynamicToolTimeoutMs(
  timeoutMs: number,
  maximum = CODEX_DYNAMIC_TOOL_MAX_TIMEOUT_MS,
): number {
  return Math.max(1, Math.min(maximum, Math.floor(timeoutMs)));
}
