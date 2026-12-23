import { interruptedResult } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import { ToolInterruptions } from "../../../packages/agent-core/src/tool-interruption.js";
import type { AnyAgentTool } from "../tools/common.js";

const waits = new Map<string, Set<ToolInterruptions>>();

export async function runLoopbackTool(
  tool: AnyAgentTool,
  runId: string | undefined,
  ...[toolCallId, args, signal]: Parameters<AnyAgentTool["execute"]>
): Promise<{ result: Awaited<ReturnType<AnyAgentTool["execute"]>>; interrupted: boolean }> {
  const { interruptible } = tool;
  if (!runId || !(typeof interruptible === "function" ? interruptible(args) : interruptible)) {
    return { result: await tool.execute(toolCallId, args, signal), interrupted: false };
  }
  let running = waits.get(runId);
  if (!running) {
    running = new Set();
    waits.set(runId, running);
  }
  const wait = new ToolInterruptions();
  const interruption = wait.register({ id: toolCallId, name: tool.name }, true, signal);
  interruption.ready(true, args);
  running.add(wait);
  try {
    const result = await interruption.run(() =>
      tool.execute(toolCallId, args, interruption.signal),
    );
    return interruption.interrupted
      ? { result: interruptedResult(result), interrupted: true }
      : { result, interrupted: false };
  } catch (error) {
    if (interruption.interrupted && !signal?.aborted) {
      return { result: interruptedResult(), interrupted: true };
    }
    throw error;
  } finally {
    running.delete(wait);
    if (running.size === 0) {
      waits.delete(runId);
    }
  }
}

export function captureLoopbackToolWaits(runId: string): () => void {
  const waitsAtSubmission = waits.get(runId);
  const running = [...(waitsAtSubmission ?? [])];
  return () => {
    for (const wait of running) {
      if (waitsAtSubmission?.has(wait)) {
        wait.interrupt();
      }
    }
  };
}
