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
  let stops = state.recovery?.blocked;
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
    batch.config.onToolRepeat?.(verdict);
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
  if (blocks.size === 0) {
    return undefined;
  }
  if (blocks.size === calls.length) {
    const limit = batch.config.toolRepeatRecoveryAttempts;
    if ((limit === 1 || limit === 2) && !batch.signal?.aborted) {
      const recovery = (state.recovery ??= { attempts: 0, blocked: stops });
      if (recovery.attempts < limit) {
        batch.toolPlan.repeatRecoveryAttempt ??= ++recovery.attempts;
      }
    }
    return completeToolRepeatStopBatch(batch, blocks);
  }
  batch.repeatBlocks = blocks;
  return undefined;
}

async function completeToolRepeatStopBatch(
  batch: ToolBatchContext,
  blocks: ReadonlyMap<AgentToolCall, ToolRepeatVerdict>,
): Promise<ExecutedToolCallBatch> {
  const attempt = batch.toolPlan.repeatRecoveryAttempt;
  if (!attempt) {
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
        result: createToolRepeatStopResult(verdict, attempt),
        isError: true,
        executionStarted: false,
        ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
      },
      toolCall.arguments,
    );
    await emitToolExecutionEnd(finalized, batch);
    messages.push(await emitToolResultMessage(finalized, batch.emit));
  }
  return {
    messages,
    steeringMessages: [],
    terminalToolCallIds: attempt ? [] : Array.from(blocks.keys(), (call) => call.id),
    terminate: !attempt,
    repeatStop: attempt ? undefined : blocks.values().next().value,
  };
}
