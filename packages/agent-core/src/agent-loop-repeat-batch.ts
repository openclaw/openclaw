import type { ToolResultMessage } from "@openclaw/llm-core";
import type { ToolBatchContext } from "./agent-loop.js";
import {
  emitToolExecutionStart,
  emitToolExecutionEnd,
  emitToolResultMessage,
  type ExecutedToolCallBatch,
} from "./agent-stream-response.js";
import {
  finalizeToolCallOutcome,
  hidesToolCallFromChannelProgress,
  type ResolvedToolCallOutcome,
} from "./tool-call-outcome.js";
import {
  createToolRepeatStopResult,
  observeToolRepeat,
  type ToolRepeatState,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import type { AgentToolCall } from "./types.js";

/** Block every copy of a capped call before effects start, not its independent siblings. */
export async function guardToolRepeatBatch(
  batch: ToolBatchContext,
  calls: AgentToolCall[],
  state: ToolRepeatState,
  resolveTool: (batch: ToolBatchContext, call: AgentToolCall) => Promise<ResolvedToolCallOutcome>,
): Promise<ExecutedToolCallBatch | undefined> {
  const keys: (string | undefined)[] = [];
  let stops: Map<string, ToolRepeatVerdict> | undefined;
  for (const call of calls) {
    if (batch.signal?.aborted) {
      break;
    }
    const resolution = await resolveTool(batch, call);
    const verdict = observeToolRepeat(
      state,
      resolution.kind === "resolved" ? (resolution.toolCall ?? call) : call,
      resolution.kind === "resolved" ? resolution.tool : undefined,
    );
    const key = state.key;
    keys.push(key);
    if (!verdict) {
      continue;
    }
    batch.config.onToolRepeat?.(verdict);
    if (verdict.kind === "note") {
      (batch.repeatNotes ??= []).push(verdict);
    } else if (key !== undefined) {
      stops ??= new Map();
      if (!stops.has(key)) {
        stops.set(key, verdict);
      }
    }
  }
  if (!stops) {
    return undefined;
  }
  const blocks = new Map<AgentToolCall, ToolRepeatVerdict>();
  for (const [index, call] of calls.entries()) {
    const key = keys[index];
    const verdict = key === undefined ? undefined : stops.get(key);
    if (verdict) {
      blocks.set(call, verdict);
    }
  }
  if (blocks.size === calls.length) {
    return completeToolRepeatStopBatch(batch, blocks);
  }
  batch.repeatBlocks = blocks;
  return undefined;
}

/** A wholly blocked batch ends the turn without consuming queued steering. */
async function completeToolRepeatStopBatch(
  batch: ToolBatchContext,
  blocks: ReadonlyMap<AgentToolCall, ToolRepeatVerdict>,
): Promise<ExecutedToolCallBatch> {
  // Stop sampling now; results still publish after earlier streamed work.
  batch.onTerminalLoop?.();
  await batch.waitForPrevious?.();
  const messages: ToolResultMessage[] = [];
  for (const [toolCall, verdict] of blocks) {
    const resolution = batch.resolved.get(toolCall);
    const effectiveCall =
      resolution?.kind === "resolved" ? (resolution.toolCall ?? toolCall) : toolCall;
    const hideFromChannelProgress = hidesToolCallFromChannelProgress(batch, toolCall);
    await emitToolExecutionStart(batch, effectiveCall, hideFromChannelProgress);
    const finalized = await finalizeToolCallOutcome(
      batch,
      {
        toolCall: effectiveCall,
        result: createToolRepeatStopResult(verdict),
        isError: true,
        executionStarted: false,
        ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
      },
      effectiveCall.arguments,
    );
    await emitToolExecutionEnd(finalized, batch);
    messages.push(await emitToolResultMessage(finalized, batch.emit));
  }
  return {
    messages,
    steeringMessages: [],
    terminalToolCallIds: Array.from(blocks.keys(), (call) => call.id),
    terminate: true,
    repeatStop: blocks.values().next().value,
  };
}
