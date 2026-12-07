import type { TSchema } from "typebox";
import {
  copyInternalToolExecutionPreparer,
  copyInternalToolRepeatArguments,
} from "../../../../packages/agent-core/src/internal-hooks.js";
import { copyCodeModeControlToolIdentity } from "../../code-mode-control-tools.js";
import type { AgentTool } from "../../runtime/index.js";
import { copyToolPolicyNames } from "../../tool-operation-identity.js";
import { copyAgentToolReplaySafety } from "../../tool-replay-safety.js";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.js";

function toolDefinitionMetadata<TParams extends TSchema>(
  tool: Omit<AgentTool<TParams>, "execute">,
): Omit<AgentTool<TParams>, "execute"> {
  return {
    name: tool.name,
    label: tool.label,
    ...(tool.hideFromChannelProgress === true ? { hideFromChannelProgress: true } : {}),
    ...(tool.resultContentSource ? { resultContentSource: tool.resultContentSource } : {}),
    description: tool.description,
    parameters: tool.parameters,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    prepareArguments: tool.prepareArguments,
    executionMode: tool.executionMode,
    interruptible: tool.interruptible,
    repeatable: tool.repeatable,
    ...(tool.async === false ? { async: false as const } : {}),
  };
}

export function wrapToolDefinition<
  TParams extends TSchema = TSchema,
  TDetails = unknown,
  TState = unknown,
>(
  definition: ToolDefinition<TParams, TDetails, TState>,
  ctxFactory?: () => ExtensionContext,
): AgentTool<TParams, TDetails> {
  const tool: AgentTool<TParams, TDetails> = {
    ...toolDefinitionMetadata(definition),
    execute: (toolCallId, params, signal, onUpdate) =>
      definition.execute(toolCallId, params, signal, onUpdate, ctxFactory?.() as ExtensionContext),
  };
  copyInternalToolRepeatArguments(definition, tool);
  copyToolPolicyNames(definition, tool);
  copyCodeModeControlToolIdentity(definition, tool);
  copyAgentToolReplaySafety(definition, tool);
  return copyInternalToolExecutionPreparer(definition, tool);
}

/**
 * Synthesize a minimal ToolDefinition from an AgentTool.
 *
 * This keeps AgentSession's internal registry definition-first even when a caller
 * provides plain AgentTool overrides that do not include prompt metadata or renderers.
 */
export function createToolDefinitionFromAgentTool(tool: AgentTool): ToolDefinition {
  const definition: ToolDefinition = {
    ...toolDefinitionMetadata(tool),
    execute: async (toolCallId, params, signal, onUpdate) =>
      tool.execute(toolCallId, params, signal, onUpdate),
  };
  copyInternalToolRepeatArguments(tool, definition);
  copyToolPolicyNames(tool, definition);
  copyCodeModeControlToolIdentity(tool, definition);
  copyAgentToolReplaySafety(tool, definition);
  return copyInternalToolExecutionPreparer(tool, definition);
}
