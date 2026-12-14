import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { validateToolArguments } from "../../packages/agent-core/src/validation.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type ToolExecutionValidator = (params: unknown) => void | Promise<void>;
type ScopedToolExecutionValidator = {
  toolCallId: string;
  validate: ToolExecutionValidator;
};

const executionValidators = resolveGlobalSingleton(
  Symbol.for("openclaw.toolExecutionValidationContext"),
  () => new AsyncLocalStorage<ScopedToolExecutionValidator>(),
);

function rejectClosedToolExecutionValidation(): never {
  throw new Error("Tool execution validation scope is closed");
}

export async function runWithToolExecutionValidation<T>(
  toolCallId: string,
  validator: ToolExecutionValidator,
  execute: () => Promise<T>,
): Promise<T> {
  const scope = { toolCallId, validate: validator };
  try {
    return await executionValidators.run(scope, execute);
  } finally {
    scope.validate = rejectClosedToolExecutionValidation;
  }
}

export async function validateToolExecutionParams(
  toolCallId: string,
  params: unknown,
): Promise<void> {
  const scopedValidator = executionValidators.getStore();
  if (scopedValidator?.toolCallId === toolCallId) {
    await scopedValidator.validate(params);
  }
}

function isToolParameters(
  value: unknown,
): value is Parameters<typeof validateToolArguments>[0]["parameters"] {
  return isRecord(value);
}

export function coerceToolExecutionArguments(
  tool: { name: string; description?: string },
  parameters: unknown,
  args: unknown,
): unknown {
  if (!isToolParameters(parameters) || !isRecord(args)) {
    return args;
  }
  try {
    const coerced = validateToolArguments(
      { name: tool.name, description: tool.description ?? "", parameters },
      { type: "toolCall", id: tool.name, name: tool.name, arguments: args },
    );
    if (isRecord(coerced)) {
      for (const symbol of Object.getOwnPropertySymbols(args)) {
        Object.defineProperty(coerced, symbol, Object.getOwnPropertyDescriptor(args, symbol)!);
      }
    }
    return coerced;
  } catch {
    return args;
  }
}
