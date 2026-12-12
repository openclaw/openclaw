import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../../agent-tool-metadata.js";
import type { AnyAgentTool } from "../../agent-tools.types.js";
import { isParticipationGatedTool } from "../../participation-ceiling.js";
import { readToolExecutionRefusal } from "../../tool-effect-receipt.js";
import { applyEmbeddedAttemptToolsAllow } from "./attempt-tool-construction-plan.js";

/**
 * A session lists one tool set: what a run allowlist omits stays listed and refuses its
 * calls. A tool another owner already refused with an inert gate keeps that refusal.
 */
export function gateEmbeddedAttemptToolsAllow<T extends AnyAgentTool>(
  tools: T[],
  toolsAllow?: string[],
  options?: { toolMeta?: (tool: T) => { pluginId: string } | undefined },
): T[] {
  return applyEmbeddedAttemptToolsAllow(tools, toolsAllow, {
    ...options,
    onDenied(tool) {
      // An unavailable tool can still run part of its work (a scoped read split); only an
      // inert refusal keeps its own message.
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
      // Plugin and MCP ownership keep the catalog id; copying it also copies availability, so
      // re-mark as a run-policy refusal: an allowlist that names nothing callable stays an error.
      return markAgentToolExecutionUnavailable(copyAgentToolMetadata(tool, gated), true);
    },
  });
}
