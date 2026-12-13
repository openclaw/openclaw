import { pruneMapToMaxSize, touchBoundedSet } from "../infra/map-size.js";

const adjustedParamsByToolCallId = new Map<string, unknown>();
export const preExecutionBlockedToolCallIds = new Set<string>();
export const structuredReplaySafeToolCallIds = new Set<string>();
const trackedToolCallIds = new Map<string, boolean>();
// A dispatcher (dispatch_action/tool_call) that failed because its catalog id named no tool.
// This is a positive "catalog miss" signal: the target never resolved, so nothing ran. It is
// distinct from a dispatch whose target resolved and then threw — both surface the same empty
// tool result, so the observer cannot tell them apart from the result alone.
const unresolvedDispatchTargetToolCallIds = new Set<string>();
// Catalog id resolved by a dispatch_action call. When the resolved target throws, the thrown
// result carries no details.tool.id, so the observer reads this to match a later retry of the
// same catalog target without letting an unrelated dispatch clear the failure.
const resolvedDispatchTargetByToolCallId = new Map<string, string>();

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

/** Records that a dispatcher call's catalog id named no tool, so its target never ran. */
export function recordUnresolvedDispatchTarget(toolCallId: string, runId?: string): void {
  touchBoundedSet(
    unresolvedDispatchTargetToolCallIds,
    buildAdjustedParamsKey({ runId, toolCallId }),
    1024,
  );
}

/** Consumes the catalog-miss signal for one dispatcher call (one-shot, like the other maps). */
export function consumeUnresolvedDispatchTarget(toolCallId: string, runId?: string): boolean {
  const key = buildAdjustedParamsKey({ runId, toolCallId });
  if (unresolvedDispatchTargetToolCallIds.delete(key)) {
    return true;
  }
  // The dispatcher and the terminal observer can disagree on whether the run id scopes the
  // key (the tool context may omit it). Fall back to the bare toolCallId so the signal still
  // reaches the observer instead of leaking.
  return unresolvedDispatchTargetToolCallIds.delete(buildAdjustedParamsKey({ toolCallId }));
}

/** Records the catalog id resolved by a dispatch_action call before its target executes. */
export function recordResolvedDispatchTarget(
  toolCallId: string,
  targetId: string,
  runId?: string,
): void {
  resolvedDispatchTargetByToolCallId.set(buildAdjustedParamsKey({ runId, toolCallId }), targetId);
  pruneMapToMaxSize(resolvedDispatchTargetByToolCallId, 1024);
}

/** Consumes the resolved catalog id for one dispatcher call (one-shot). */
export function consumeResolvedDispatchTarget(
  toolCallId: string,
  runId?: string,
): string | undefined {
  const key = buildAdjustedParamsKey({ runId, toolCallId });
  const targetId = resolvedDispatchTargetByToolCallId.get(key);
  resolvedDispatchTargetByToolCallId.delete(key);
  if (targetId !== undefined) {
    return targetId;
  }
  const fallbackKey = buildAdjustedParamsKey({ toolCallId });
  const fallback = resolvedDispatchTargetByToolCallId.get(fallbackKey);
  resolvedDispatchTargetByToolCallId.delete(fallbackKey);
  return fallback;
}

export function resetAdjustedParamsByToolCallIdForTests(): void {
  adjustedParamsByToolCallId.clear();
  preExecutionBlockedToolCallIds.clear();
  trackedToolCallIds.clear();
  structuredReplaySafeToolCallIds.clear();
  unresolvedDispatchTargetToolCallIds.clear();
  resolvedDispatchTargetByToolCallId.clear();
}
