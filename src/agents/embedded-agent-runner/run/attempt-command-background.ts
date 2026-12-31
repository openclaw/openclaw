import { emitAgentRunStatusEvent } from "../../../infra/agent-run-status-events.js";
import type { CommandBackground } from "../../../sessions/session-controller.contracts.js";
import { hasRunWorkflowSkill } from "../../../skills/runtime/run-usage.js";
import {
  listForegroundCommandsFromRun,
  onCommandHandoffChanged,
} from "../../bash-process-registry.js";
import { awaitExecsForYield } from "../../bash-tools.exec-notify.js";
import { hasExitWake } from "../../bash-tools.exec-output.js";
import type { AgentSession } from "../../sessions/index.js";

export function createCommandBackground(params: {
  runId: string;
  sessionKey?: string;
  agent: Pick<
    AgentSession["agent"],
    "getToolInterruptionStatus" | "subscribeToolInterruptionStatus"
  >;
  isOpen: () => boolean;
  yieldTurn?: () => boolean;
}): CommandBackground & { dispose: () => void } {
  const { runId, agent, yieldTurn } = params;
  const available = () => {
    if (!yieldTurn || !params.isOpen() || !hasRunWorkflowSkill(runId)) {
      return false;
    }
    const { interruptible, blocked } = agent.getToolInterruptionStatus();
    const tools = [...interruptible, ...blocked];
    const commands = listForegroundCommandsFromRun(runId);
    const [tool] = tools;
    const [command] = commands;
    return (
      tools.length === 1 &&
      commands.length === 1 &&
      tool?.toolName === "exec" &&
      command !== undefined &&
      hasExitWake(command)
    );
  };
  let announced = false;
  const announce = () => {
    const next = available();
    if (next !== announced) {
      announced = next;
      emitAgentRunStatusEvent({ runId, sessionKey: params.sessionKey, phase: "running_tool" });
    }
  };
  const stopTools = agent.subscribeToolInterruptionStatus(announce);
  const stopHandoffs = onCommandHandoffChanged(announce);
  const dispose = () => {
    stopTools();
    stopHandoffs();
  };
  return {
    available,
    dispose,
    async move(request) {
      if (!available() || !yieldTurn?.()) {
        return false;
      }
      const moved = listForegroundCommandsFromRun(runId).filter((session) => {
        session.request = request;
        session.detachFromRequest?.();
        session.yieldToBackground?.();
        return session.backgrounded && !session.exited;
      });
      await awaitExecsForYield(moved, runId);
      return moved.length > 0;
    },
  };
}
