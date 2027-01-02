import type { ToolResultMessage } from "@openclaw/llm-core";
import type { ToolBatchContext } from "./agent-loop.js";
import {
  emitToolExecutionStart,
  emitToolExecutionEnd,
  emitToolResultMessage,
  type ExecutedToolCallBatch,
} from "./agent-stream-response.js";
import { hasEffectiveBeforeToolCall } from "./internal-hooks.js";
import {
  finalizeToolCallOutcome,
  hidesToolCallFromChannelProgress,
  type ResolvedToolCallOutcome,
} from "./tool-call-outcome.js";
import {
  createToolRepeatStopResult,
  observeToolRepeat,
  TOOL_REPEAT_STOP_AT,
  type ToolRepeatState,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import type { AgentToolCall } from "./types.js";

export async function guardToolRepeatBatch(
  batch: ToolBatchContext,
  calls: AgentToolCall[],
  state: ToolRepeatState,
  resolveTool: (batch: ToolBatchContext, call: AgentToolCall) => Promise<ResolvedToolCallOutcome>,
): Promise<ExecutedToolCallBatch | undefined> {
  const keys: Pick<ToolRepeatState, "key" | "exactKey">[] = [];
  let stops: Map<string, ToolRepeatVerdict> | undefined;
  let pending: ToolRepeatVerdict[] | undefined;
  for (const call of calls) {
    if (batch.signal?.aborted) {
      break;
    }
    const resolution = await resolveTool(batch, call);
    const verdict = observeToolRepeat(
      state,
      call,
      resolution.kind === "resolved" ? resolution.tool : undefined,
      !hasEffectiveBeforeToolCall(batch.config.beforeToolCall),
    );
    const { key, exactKey } = state;
    keys.push({ key, exactKey });
    if (!verdict) {
      continue;
    }
    if (batch.config.onToolRepeat) {
      if (verdict.kind === "stop" || pending) {
        (pending ??= []).push(verdict);
      } else {
        batch.config.onToolRepeat(verdict);
      }
    }
    if (verdict.kind === "note") {
      (batch.repeatNotes ??= []).push(verdict);
    } else if (key !== undefined) {
      stops ??= new Map();
      if (state.count >= TOOL_REPEAT_STOP_AT && !stops.has(key)) {
        stops.set(key, verdict);
      }
      // Exact copies can straddle a policy change in this batch. A projected-only
      // streak must not mask a sibling whose label is significant under the new policy.
      if (
        exactKey !== undefined &&
        state.exactCount >= TOOL_REPEAT_STOP_AT &&
        !stops.has(exactKey)
      ) {
        stops.set(exactKey, verdict);
      }
    }
  }
  if (!stops) {
    return undefined;
  }
  const blocks = new Map<AgentToolCall, ToolRepeatVerdict>();
  for (const [index, call] of calls.entries()) {
    const observed = keys[index];
    const verdict =
      (observed?.key === undefined ? undefined : stops.get(observed.key)) ??
      (observed?.exactKey === undefined ? undefined : stops.get(observed.exactKey));
    if (verdict) {
      blocks.set(call, verdict);
    }
  }
  const allBlocked = blocks.size === calls.length;
  const limit = batch.config.toolRepeatRecovery?.attempts ?? 0;
  const recovering =
    allBlocked &&
    !batch.signal?.aborted &&
    (batch.toolPlan.recoveringRepeat || state.recovery.recoveriesUsed < limit);
  for (const verdict of pending ?? []) {
    batch.config.onToolRepeat?.(verdict, allBlocked && !recovering);
  }
  if (allBlocked) {
    if (recovering && !batch.toolPlan.recoveringRepeat) {
      batch.toolPlan.recoveringRepeat = true;
      state.recovery.recoveriesUsed++;
    }
    return completeToolRepeatStopBatch(batch, blocks, recovering);
  }
  batch.repeatBlocks = blocks;
  return undefined;
}

async function completeToolRepeatStopBatch(
  batch: ToolBatchContext,
  blocks: ReadonlyMap<AgentToolCall, ToolRepeatVerdict>,
  recovering: boolean,
): Promise<ExecutedToolCallBatch> {
  if (!recovering) {
    batch.onTerminalLoop?.();
  }
  await batch.waitForPrevious?.();
  const messages: ToolResultMessage[] = [];
  for (const [toolCall, verdict] of blocks) {
    const hideFromChannelProgress = hidesToolCallFromChannelProgress(batch, toolCall);
    await emitToolExecutionStart(batch, toolCall, hideFromChannelProgress);
    const finalized = await finalizeToolCallOutcome(
      batch,
      {
        toolCall,
        result: createToolRepeatStopResult(verdict, recovering),
        isError: true,
        executionStarted: false,
        ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
      },
      toolCall.arguments,
    );
    await emitToolExecutionEnd(finalized, batch);
    messages.push(await emitToolResultMessage(finalized, batch.emit));
  }
  if (recovering) {
    return { messages, steeringMessages: [], terminalToolCallIds: [], terminate: false };
  }
  return {
    messages,
    steeringMessages: [],
    terminalToolCallIds: Array.from(blocks.keys(), (call) => call.id),
    terminate: true,
    repeatStop: blocks.values().next().value,
  };
}
