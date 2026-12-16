import type { ToolGrant } from "../../../shared/tool-grant.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../../agent-tool-metadata.js";
import type { AnyAgentTool } from "../../agent-tools.types.js";
import { isParticipationGatedTool } from "../../participation-ceiling.js";
import { readToolExecutionRefusal } from "../../tool-effect-receipt.js";
import { applyEmbeddedAttemptToolsAllow } from "./attempt-tool-construction-plan.js";

export function gateEmbeddedAttemptToolsAllow<T extends AnyAgentTool>(
  tools: T[],
  toolsAllow?: ToolGrant,
  options?: { toolMeta?: (tool: T) => { pluginId: string } | undefined },
): T[] {
  return applyEmbeddedAttemptToolsAllow(tools, toolsAllow, {
    ...options,
    onDenied(tool) {
      if (
        readToolExecutionRefusal(tool.execute)?.pureGate === true &&
        !isParticipationGatedTool(tool)
      ) {
        return tool;
      }
      const gated = gateAgentToolExecution(
        tool,
        `${tool.name} is outside the tools this run allows. Do not retry ${tool.name}.`,
      );
      return markAgentToolExecutionUnavailable(copyAgentToolMetadata(tool, gated), true);
    },
  });
}
