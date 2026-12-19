import { Check } from "typebox/value";
import {
  markToolExecutionNotStarted,
  markToolExecutionRefused,
  readToolExecutionRefusal,
} from "./tool-effect-receipt.js";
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
    liveParameters?: ToolDefinition["parameters"];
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

export function getAgentToolAvailabilityBinding(
  tool: object,
): AgentToolAvailabilityBinding | undefined {
  return availabilityBindings.get(tool)?.binding;
}

export function isAgentToolExecutionAvailable(tool: object): boolean {
  return availabilityBindings.get(tool)?.executionDenied !== true;
}

export function retainLiveToolParameters(
  tool: ToolDefinition,
  liveParameters: ToolDefinition["parameters"],
): void {
  availabilityBindings.set(tool, { liveParameters, ...availabilityBindings.get(tool) });
}

export function checkPinnedToolArguments(tool: AnyAgentTool, args: unknown): void {
  const live = availabilityBindings.get(tool)?.liveParameters;
  if (live && !isInertAgentToolGate(tool) && !Check(live, args)) {
    throw markToolExecutionNotStarted(
      new Error(
        `${tool.name} did not run: its inputs have changed. Use /compact to refresh its definition.`,
      ),
    );
  }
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

export type GatedToolResult = Awaited<ReturnType<AnyAgentTool["execute"]>>;

export type HeldAgentToolCall = {
  toolCallId: string;
  params: unknown;
  signal?: AbortSignal;
  onUpdate?: Parameters<AnyAgentTool["execute"]>[3];
  refuse: (message?: string, details?: Record<string, unknown>) => GatedToolResult;
};

export function gateAgentToolExecution<T extends AnyAgentTool>(
  tool: T,
  message: string,
  details?: Record<string, unknown>,
  cause?: "participation",
  hold?: (call: HeldAgentToolCall) => Promise<GatedToolResult>,
): T {
  const refuse = (reason = message, extra?: Record<string, unknown>) =>
    markToolExecutionRefused(textResult(reason, { ...details, ...extra, gated: true }), {
      kind: "gated",
      reason,
    });
  const execute: T["execute"] = hold
    ? async (toolCallId, params, signal, onUpdate) =>
        await hold({ toolCallId, params, signal, onUpdate, refuse })
    : async () => refuse();
  markToolExecutionRefused(execute, {
    kind: "gated",
    reason: message,
    pureGate: true,
    ...(cause ? { cause } : {}),
    ...(hold ? { held: () => refuse() } : {}),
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

export function isInertAgentToolGate(tool: Pick<AnyAgentTool, "execute">): boolean {
  const refusal = readToolExecutionRefusal(tool.execute);
  return refusal?.pureGate === true && refusal.held === undefined;
}

export async function executeAgentToolGate(
  tool: Pick<AnyAgentTool, "execute">,
  ...args: Parameters<AnyAgentTool["execute"]>
): Promise<GatedToolResult> {
  const held = readToolExecutionRefusal(tool.execute)?.held;
  return held ? held() : await tool.execute(...args);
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
