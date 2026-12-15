import { interruptedResult } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import { ToolInterruptions } from "../../../packages/agent-core/src/tool-interruption.js";
import type { AnyAgentTool } from "../tools/common.js";

const waits = new Set<{ runId: string; interruptions: ToolInterruptions }>();

export async function runLoopbackTool(
  tool: AnyAgentTool,
  runId: string | undefined,
  ...[toolCallId, args, signal]: Parameters<AnyAgentTool["execute"]>
): ReturnType<AnyAgentTool["execute"]> {
  const { interruptible } = tool;
  if (!runId || !(typeof interruptible === "function" ? interruptible(args) : interruptible)) {
    return await tool.execute(toolCallId, args, signal);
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
    return interruption.interrupted ? interruptedResult(result) : result;
  } catch (error) {
    if (interruption.interrupted && !signal?.aborted) {
      return interruptedResult();
    }
    throw error;
  } finally {
    waits.delete(wait);
  }
}

export function interruptLoopbackToolWaits(runId: string): void {
  for (const wait of waits) {
    if (wait.runId === runId) {
      wait.interruptions.interrupt();
    }
  }
}
