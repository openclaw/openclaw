import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { interruptedResult } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import {
  isSteeringWait,
  ToolInterruptedByUser,
  ToolInterruptions,
} from "../../../packages/agent-core/src/tool-interruption.js";
import { isAbortError } from "../../infra/abort-signal.js";
import type { AnyAgentTool } from "../tools/common.js";

const WAIT_ENDED_MESSAGE =
  "This wait ended early because a new message arrived. What it was waiting for keeps running; do not start it again.";

type LoopbackRun = { waits: Set<ToolInterruptions>; unreadMessages: number };

const runs = new Map<string, LoopbackRun>();

function openRun(runId: string): LoopbackRun {
  let run = runs.get(runId);
  if (!run) {
    run = { waits: new Set(), unreadMessages: 0 };
    runs.set(runId, run);
  }
  return run;
}

function closeRunIfIdle(runId: string, run: LoopbackRun): void {
  if (run.waits.size === 0 && run.unreadMessages === 0 && runs.get(runId) === run) {
    runs.delete(runId);
  }
}

function endsForMessage(tool: AnyAgentTool, args: unknown): boolean {
  const { interruptible } = tool;
  if (tool.name === "process") {
    return isSteeringWait(tool.name, args);
  }
  return typeof interruptible === "function" ? interruptible(args) : interruptible === true;
}

export async function runLoopbackTool(
  tool: AnyAgentTool,
  runId: string | undefined,
  ...[toolCallId, args, signal]: Parameters<AnyAgentTool["execute"]>
): Promise<{ result: Awaited<ReturnType<AnyAgentTool["execute"]>>; interrupted: boolean }> {
  if (!runId || !endsForMessage(tool, args)) {
    return { result: await tool.execute(toolCallId, args, signal), interrupted: false };
  }
  const run = openRun(runId);
  const wait = new ToolInterruptions();
  const interruption = wait.register({ id: toolCallId, name: tool.name }, true, signal);
  interruption.ready(true, args);
  run.waits.add(wait);
  try {
    const execution = interruption.run(() => tool.execute(toolCallId, args, interruption.signal));
    if (run.unreadMessages > 0) {
      wait.interrupt();
    }
    const result = await execution;
    const status = asOptionalRecord(result.details)?.status;
    return interruption.interrupted && status !== "completed" && status !== "failed"
      ? { result: interruptedResult(result, WAIT_ENDED_MESSAGE), interrupted: true }
      : { result, interrupted: false };
  } catch (error) {
    if (
      interruption.interrupted &&
      !signal?.aborted &&
      (error instanceof ToolInterruptedByUser || isAbortError(error))
    ) {
      return { result: interruptedResult(undefined, WAIT_ENDED_MESSAGE), interrupted: true };
    }
    throw error;
  } finally {
    run.waits.delete(wait);
    closeRunIfIdle(runId, run);
  }
}

/** Ends the run's tool waits, and any that start before the returned callback reports the message read. */
export function endLoopbackToolWaitsUntilRead(runId: string): () => void {
  const run = openRun(runId);
  run.unreadMessages += 1;
  for (const wait of run.waits) {
    wait.interrupt();
  }
  let read = false;
  return () => {
    if (read) {
      return;
    }
    read = true;
    run.unreadMessages -= 1;
    closeRunIfIdle(runId, run);
  };
}
