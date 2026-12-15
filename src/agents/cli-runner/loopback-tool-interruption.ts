import { interruptedResult } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import { ToolInterruptions } from "../../../packages/agent-core/src/tool-interruption.js";
import type { AnyAgentTool } from "../tools/common.js";

const waits = new Set<{ runId: string; interruptions: ToolInterruptions }>();

export async function runLoopbackTool(
  tool: AnyAgentTool,
  runId: string | undefined,
  ...[toolCallId, args, signal]: Parameters<AnyAgentTool["execute"]>
): Promise<{ result: Awaited<ReturnType<AnyAgentTool["execute"]>>; interrupted: boolean }> {
  const { interruptible } = tool;
  if (!runId || !(typeof interruptible === "function" ? interruptible(args) : interruptible)) {
    return { result: await tool.execute(toolCallId, args, signal), interrupted: false };
  }
  const wait = { runId, interruptions: new ToolInterruptions() };
  const interruption = wait.interruptions.register(
    { id: toolCallId, name: tool.name },
    true,
    signal,
  );
  interruption.ready(true);
  waits.add(wait);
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
    waits.delete(wait);
  }
}

export function captureLoopbackToolWaits(runId: string): () => void {
  const running = [...waits].filter((wait) => wait.runId === runId);
  return () => {
    for (const wait of running) {
      if (waits.has(wait)) {
        wait.interruptions.interrupt();
      }
    }
  };
}
