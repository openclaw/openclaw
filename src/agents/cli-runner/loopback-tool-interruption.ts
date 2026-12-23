import { interruptedResult } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import { ToolInterruptions } from "../../../packages/agent-core/src/tool-interruption.js";
import type { AnyAgentTool } from "../tools/common.js";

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

export async function runLoopbackTool(
  tool: AnyAgentTool,
  runId: string | undefined,
  ...[toolCallId, args, signal]: Parameters<AnyAgentTool["execute"]>
): Promise<{ result: Awaited<ReturnType<AnyAgentTool["execute"]>>; interrupted: boolean }> {
  const { interruptible } = tool;
  if (!runId || !(typeof interruptible === "function" ? interruptible(args) : interruptible)) {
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
    return interruption.interrupted
      ? { result: interruptedResult(result), interrupted: true }
      : { result, interrupted: false };
  } catch (error) {
    if (interruption.interrupted && !signal?.aborted) {
      return { result: interruptedResult(), interrupted: true };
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
