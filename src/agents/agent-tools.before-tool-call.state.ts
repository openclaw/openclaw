import { pruneMapToMaxSize } from "../infra/map-size.js";

export type DispatchedToolExecutionTarget = {
  id: string;
  name: string;
  source: string;
  coreTool?: boolean;
  input: unknown;
  executionStarted?: boolean;
  executionStartedConfirmed?: boolean;
  sideEffectPluginId?: string;
};

const adjustedParamsByToolCallId = new Map<string, unknown>();
export const preExecutionBlockedToolCallIds = new Set<string>();
export const structuredReplaySafeToolCallIds = new Set<string>();
const dispatchedTargetsByToolCallId = new Map<string, DispatchedToolExecutionTarget>();
const trackedToolCallIds = new Map<string, boolean>();

export function buildAdjustedParamsKey(params: { runId?: string; toolCallId: string }): string {
  if (params.runId && params.runId.trim()) {
    return `${params.runId}:${params.toolCallId}`;
  }
  return params.toolCallId;
}

export function recordAdjustedParamsForToolCall(
  toolCallId: string | undefined,
  params: unknown,
  runId?: string,
): void {
  if (!toolCallId) {
    return;
  }
  let snapshot: unknown;
  try {
    snapshot = structuredClone(params);
  } catch {
    return;
  }
  adjustedParamsByToolCallId.set(buildAdjustedParamsKey({ runId, toolCallId }), snapshot);
  pruneMapToMaxSize(adjustedParamsByToolCallId, 1024);
}

export function consumeAdjustedParamsForToolCall(toolCallId: string, runId?: string): unknown {
  const key = buildAdjustedParamsKey({ runId, toolCallId });
  const params = adjustedParamsByToolCallId.get(key);
  adjustedParamsByToolCallId.delete(key);
  return params;
}

export function peekAdjustedParamsForToolCall(toolCallId: string, runId?: string): unknown {
  return adjustedParamsByToolCallId.get(buildAdjustedParamsKey({ runId, toolCallId }));
}

export function consumePreExecutionBlockedToolCall(toolCallId: string, runId?: string): boolean {
  return preExecutionBlockedToolCallIds.delete(buildAdjustedParamsKey({ runId, toolCallId }));
}

export function peekPreExecutionBlockedToolCall(toolCallId: string, runId?: string): boolean {
  return preExecutionBlockedToolCallIds.has(buildAdjustedParamsKey({ runId, toolCallId }));
}

export function recordToolExecutionTracked(toolCallId: string, runId?: string): void {
  const key = buildAdjustedParamsKey({ runId, toolCallId });
  if (!trackedToolCallIds.has(key)) {
    trackedToolCallIds.set(key, false);
  }
}

export function recordToolExecutionStarted(toolCallId: string, runId?: string): void {
  trackedToolCallIds.set(buildAdjustedParamsKey({ runId, toolCallId }), true);
}

export function clearTrackedToolExecution(toolCallId: string, runId?: string): void {
  trackedToolCallIds.delete(buildAdjustedParamsKey({ runId, toolCallId }));
}

export function consumeTrackedToolExecutionStarted(
  toolCallId: string,
  runId?: string,
): boolean | undefined {
  const key = buildAdjustedParamsKey({ runId, toolCallId });
  const started = trackedToolCallIds.get(key);
  trackedToolCallIds.delete(key);
  return started;
}

export function recordStructuredReplaySafeToolCall(toolCallId: string, runId?: string): void {
  structuredReplaySafeToolCallIds.add(buildAdjustedParamsKey({ runId, toolCallId }));
}

export function consumeStructuredReplaySafeToolCall(toolCallId: string, runId?: string): boolean {
  return structuredReplaySafeToolCallIds.delete(buildAdjustedParamsKey({ runId, toolCallId }));
}

export function recordDispatchedTargetForToolCall(
  toolCallId: string | undefined,
  target: DispatchedToolExecutionTarget,
  runId?: string,
): void {
  if (!toolCallId) {
    return;
  }
  dispatchedTargetsByToolCallId.set(buildAdjustedParamsKey({ runId, toolCallId }), target);
  pruneMapToMaxSize(dispatchedTargetsByToolCallId, 1024);
}

export function consumeDispatchedTargetForToolCall(
  toolCallId: string,
  runId?: string,
): DispatchedToolExecutionTarget | undefined {
  const key = buildAdjustedParamsKey({ runId, toolCallId });
  const target = dispatchedTargetsByToolCallId.get(key);
  if (target !== undefined) {
    dispatchedTargetsByToolCallId.delete(key);
    return target;
  }
  if (key !== toolCallId) {
    const fallback = dispatchedTargetsByToolCallId.get(toolCallId);
    dispatchedTargetsByToolCallId.delete(toolCallId);
    return fallback;
  }
  return undefined;
}

export function resetAdjustedParamsByToolCallIdForTests(): void {
  adjustedParamsByToolCallId.clear();
  preExecutionBlockedToolCallIds.clear();
  trackedToolCallIds.clear();
  structuredReplaySafeToolCallIds.clear();
  dispatchedTargetsByToolCallId.clear();
}
