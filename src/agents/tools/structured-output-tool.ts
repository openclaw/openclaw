import { parseJsonPreservingUnsafeIntegers } from "@openclaw/ai/transports";
import type { TypeBoxValidationError } from "@openclaw/normalization-core/json-schema";
import { Type } from "typebox";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { validateJsonSchemaValueDetailed } from "../../plugins/schema-validator.js";
import type { JsonSchemaObject } from "../../shared/json-schema.types.js";
import type { SwarmStructuredOutputState } from "../subagents/registry/subagent-registry.types.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, ToolInputError } from "./common.js";

function resolveDecodedJsonTypes(value: unknown): readonly string[] {
  if (value === null) {
    return ["null"];
  }
  if (Array.isArray(value)) {
    return ["array"];
  }
  switch (typeof value) {
    case "object":
      return ["object"];
    case "boolean":
      return ["boolean"];
    case "number":
      return Number.isInteger(value) ? ["number", "integer"] : ["number"];
    default:
      return [];
  }
}

function isNonStringRootTypeError(error: TypeBoxValidationError): boolean {
  if (error.keyword !== "type" || (error.instancePath ?? "") !== "") {
    return false;
  }
  const rawType = error.params?.type;
  const expected = Array.isArray(rawType)
    ? rawType.filter((entry): entry is string => typeof entry === "string")
    : typeof rawType === "string"
      ? [rawType]
      : [];
  return expected.length > 0 && !expected.includes("string");
}

function shouldPreferDecodedValidationErrors(
  rawErrors: readonly TypeBoxValidationError[],
  decodedValue: unknown,
): boolean {
  const decodedTypes = resolveDecodedJsonTypes(decodedValue);
  if (decodedTypes.length === 0 || rawErrors.length === 0) {
    return false;
  }
  let matchedDecodedRootType = false;
  for (const [index, error] of rawErrors.entries()) {
    if (isNonStringRootTypeError(error)) {
      const rawType = error.params?.type;
      const expected = Array.isArray(rawType) ? rawType : [rawType];
      if (expected.some((type) => decodedTypes.includes(type as string))) {
        matchedDecodedRootType = true;
      }
      continue;
    }
    if (
      (error.instancePath ?? "") !== "" ||
      error.schemaPath !== "#" ||
      (error.keyword !== "anyOf" &&
        !(
          error.keyword === "oneOf" &&
          Array.isArray(error.params?.passingSchemas) &&
          error.params.passingSchemas.length === 0
        ))
    ) {
      return false;
    }
    const directBranchPath = new RegExp(`^#/${error.keyword}/\\d+$`, "u");
    let childCount = 0;
    for (let i = 0; i < index; i += 1) {
      const child = rawErrors[i];
      if (!child?.schemaPath?.startsWith(`#/${error.keyword}/`)) {
        continue;
      }
      if (!directBranchPath.test(child.schemaPath) || !isNonStringRootTypeError(child)) {
        return false;
      }
      childCount += 1;
      const childType = child.params?.type;
      const expected = Array.isArray(childType) ? childType : [childType];
      if (expected.some((type) => decodedTypes.includes(type as string))) {
        matchedDecodedRootType = true;
      }
    }
    if (childCount === 0) {
      return false;
    }
  }
  return matchedDecodedRootType;
}

const states = new Map<string, SwarmStructuredOutputState>();
const pendingExecutions = new KeyedAsyncQueue();

export function peekSwarmStructuredOutput(runId: string): SwarmStructuredOutputState | undefined {
  return states.get(runId);
}

export function consumeSwarmStructuredOutput(
  runId: string,
): SwarmStructuredOutputState | undefined {
  const state = peekSwarmStructuredOutput(runId);
  states.delete(runId);
  return state;
}

export function createStructuredOutputTool(params: {
  runId: string;
  schema: Record<string, unknown>;
  initialState?: SwarmStructuredOutputState;
  onStateChange?: (state: SwarmStructuredOutputState) => void | Promise<void>;
}): AnyAgentTool {
  const requestedSchema = JSON.stringify(params.schema);
  if (params.initialState && !states.has(params.runId)) {
    states.set(params.runId, params.initialState);
  }
  const commitState = async (next: SwarmStructuredOutputState) => {
    try {
      await params.onStateChange?.(next);
    } catch (error) {
      throw new ToolInputError(
        `Failed to persist structured_output: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    states.set(params.runId, next);
  };
  return {
    label: "Structured Output",
    name: "structured_output",
    catalogMode: "direct-only",
    displaySummary: "Record the collector result.",
    description: `Call exactly once as {"result": ...}, where result matches this JSON Schema: ${requestedSchema}. A recorded result ends your run.`,
    parameters: Type.Object(
      {
        result: Type.Unsafe({
          type: ["object", "array", "string", "number", "boolean", "null"],
        }),
      },
      { additionalProperties: false },
    ),
    execute: async (_toolCallId, args) => {
      return await pendingExecutions.enqueue(params.runId, async () => {
        const prior = states.get(params.runId);
        if (prior?.structured !== undefined) {
          throw new ToolInputError("structured_output already recorded for this run");
        }
        if (prior && prior.invalidAttempts >= 2) {
          return jsonResult({
            status: "rejected",
            success: false,
            reason: "retry_budget_exhausted",
            error: `structured_output retry budget exhausted: this call was not evaluated and the run completes without a structured result. Last validation error: ${prior.schemaError}`,
          });
        }
        let validation: ReturnType<typeof validateJsonSchemaValueDetailed>;
        try {
          const input = {
            schema: params.schema as JsonSchemaObject,
            cacheKey: `swarm-structured-output:${params.runId}`,
            value: (args as { result: unknown }).result,
          };
          validation = validateJsonSchemaValueDetailed(input);
          if (!validation.ok && typeof input.value === "string") {
            try {
              const decodedValue = parseJsonPreservingUnsafeIntegers(input.value);
              const decoded = validateJsonSchemaValueDetailed({
                ...input,
                value: decodedValue,
              });
              if (
                decoded.ok ||
                shouldPreferDecodedValidationErrors(validation.rawErrors, decodedValue)
              ) {
                validation = decoded;
              }
            } catch {}
          }
        } catch (error) {
          throw new ToolInputError(
            `Invalid sessions_spawn outputSchema: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (validation.ok) {
          await commitState({ structured: validation.value, invalidAttempts: 0 });
          // The recorded result is the collector's answer; end the turn instead of asking the model for closing text.
          return { ...jsonResult({ status: "recorded" }), terminate: true };
        }
        const invalidAttempts = (prior?.invalidAttempts ?? 0) + 1;
        const schemaError = validation.errors
          .slice(0, 3)
          .map((error) => error.text)
          .join("; ");
        await commitState({ structured: undefined, invalidAttempts, schemaError });
        if (invalidAttempts === 1) {
          throw new ToolInputError(
            `structured_output validation failed: ${schemaError}. Retry once with a corrected final result.`,
          );
        }
        return jsonResult({ status: "rejected", success: false, schemaError });
      });
    },
  };
}
