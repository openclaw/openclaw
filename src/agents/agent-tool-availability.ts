import { markToolExecutionRefused } from "./tool-effect-receipt.js";
import { createToolExecutionMatcher } from "./tool-policy-shared.js";
import type { AnyAgentTool } from "./tools/common.js";
import { textResult } from "./tools/tool-results.js";

type ToolDefinition = Pick<AnyAgentTool, "name" | "parameters" | "description">;

export type AgentToolAvailabilityBinding = {
  prepare: (
    tool: ToolDefinition,
    callableTools: ReadonlyMap<string, ToolDefinition>,
    offeredTools: ReadonlyMap<string, ToolDefinition>,
  ) => void;
  prepareBeforeNormalization?: true;
  executionSchema?: (schema: unknown) => unknown;
};

const availabilityBindings = new WeakMap<
  object,
  {
    binding?: AgentToolAvailabilityBinding;
    catalog?: { actions: readonly string[]; description: string };
    executionDenied?: true;
    runPolicyDenied?: true;
  }
>();

export function bindAgentToolAvailability<T extends object>(
  tool: T,
  binding: AgentToolAvailabilityBinding,
): T {
  availabilityBindings.set(tool, { binding });
  return tool;
}

export function bindAgentToolCatalogActions(
  tool: AnyAgentTool,
  actions: readonly string[],
  description: string,
) {
  availabilityBindings.set(tool, {
    ...availabilityBindings.get(tool),
    catalog: { actions, description },
  });
}

export function getAgentToolCatalogActions(tool: object) {
  return availabilityBindings.get(tool)?.catalog;
}

export function getAgentToolAvailabilityBinding(
  tool: object,
): AgentToolAvailabilityBinding | undefined {
  return availabilityBindings.get(tool)?.binding;
}

export function isAgentToolExecutionAvailable(tool: object): boolean {
  return availabilityBindings.get(tool)?.executionDenied !== true;
}

export function copyAgentToolAvailability<T extends object>(source: object, target: T): T {
  const metadata = availabilityBindings.get(source);
  if (metadata) {
    availabilityBindings.set(target, metadata);
  }
  const executionSchema = executionSchemas.get(source);
  if (executionSchema !== undefined) {
    executionSchemas.set(target, executionSchema);
  }
  return target;
}

export function markAgentToolExecutionUnavailable<T extends object>(tool: T, runPolicy = false): T {
  const metadata = availabilityBindings.get(tool);
  availabilityBindings.set(tool, {
    ...metadata,
    executionDenied: true,
    ...(runPolicy ? { runPolicyDenied: true as const } : {}),
  });
  return tool;
}

export function isAgentToolRunPolicyDenied(tool: object): boolean {
  return availabilityBindings.get(tool)?.runPolicyDenied === true;
}

export function gateAgentToolExecution<T extends AnyAgentTool>(
  tool: T,
  message: string,
  details?: Record<string, unknown>,
  cause?: "participation",
): T {
  const execute: T["execute"] = async () =>
    markToolExecutionRefused(textResult(message, { ...details, gated: true }), {
      kind: "gated",
      reason: message,
    });
  markToolExecutionRefused(execute, {
    kind: "gated",
    reason: message,
    pureGate: true,
    ...(cause ? { cause } : {}),
  });
  return markAgentToolExecutionUnavailable(
    copyAgentToolAvailability(tool, {
      ...tool,
      prepareArguments: undefined,
      prepareBeforeToolCallParams: undefined,
      finalizeBeforeToolCallParams: undefined,
      execute,
    }),
  );
}

export function finalizeAgentToolAvailability<T extends ToolDefinition>(
  tools: readonly T[],
  options?: {
    toolExecutionAllow?: readonly string[];
    onPrepared?: (tool: T) => void;
    beforeNormalization?: true;
  },
): T[] {
  const winners = new Map(tools.map((tool) => [tool.name, tool]));
  const executionAllowed = options?.toolExecutionAllow
    ? createToolExecutionMatcher(options.toolExecutionAllow)
    : undefined;
  const callableTools = new Map(
    [...winners].filter(
      ([, tool]) =>
        !availabilityBindings.get(tool)?.executionDenied &&
        (!executionAllowed || executionAllowed(tool.name)),
    ),
  );
  for (const tool of tools) {
    const binding = availabilityBindings.get(tool)?.binding;
    if (binding && (!options?.beforeNormalization || binding.prepareBeforeNormalization)) {
      binding.prepare(tool, callableTools, winners);
      options?.onPrepared?.(tool);
    }
  }
  return [...tools];
}

const executionSchemas = new WeakMap<object, unknown>();

export function bindAgentToolExecutionSchema<T extends object>(tool: T, schema: unknown): T {
  executionSchemas.set(tool, schema);
  return tool;
}

export function resolveAgentToolExecutionSchema(tool: object, schema: unknown): unknown {
  const declared = availabilityBindings.get(tool)?.binding?.executionSchema?.(schema);
  return declared !== undefined ? declared : (executionSchemas.get(tool) ?? schema);
}
