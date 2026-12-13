import { parseJsonPreservingUnsafeIntegers } from "@openclaw/ai/transports";
import type { TypeBoxValidationError } from "@openclaw/normalization-core/json-schema";
import { Type } from "typebox";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import {
  validateJsonSchemaValueDetailed,
  type DetailedJsonSchemaValidationError,
  type JsonSchemaValidationError,
} from "../../plugins/schema-validator.js";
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

function hasChildSchemaError(
  rawErrors: readonly TypeBoxValidationError[],
  endIndex: number,
  prefix: string,
): boolean {
  for (let i = 0; i < endIndex; i += 1) {
    if (rawErrors[i]?.schemaPath?.startsWith(prefix)) {
      return true;
    }
  }
  return false;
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
    if ((error.instancePath ?? "") !== "") {
      return false;
    }
    if (error.keyword === "type") {
      const rawType = error.params?.type;
      const expected = Array.isArray(rawType)
        ? rawType.filter((entry): entry is string => typeof entry === "string")
        : typeof rawType === "string"
          ? [rawType]
          : [];
      if (expected.length === 0 || expected.includes("string")) {
        return false;
      }
      if (expected.some((type) => decodedTypes.includes(type))) {
        matchedDecodedRootType = true;
      }
      continue;
    }
    if (error.keyword === "boolean") {
      continue;
    }
    if (
      error.keyword === "const" &&
      error.params !== undefined &&
      Object.hasOwn(error.params, "allowedValue") &&
      typeof error.params.allowedValue !== "string"
    ) {
      continue;
    }
    if (
      error.keyword === "enum" &&
      Array.isArray(error.params?.allowedValues) &&
      error.params.allowedValues.length > 0 &&
      error.params.allowedValues.every((entry) => typeof entry !== "string")
    ) {
      continue;
    }
    if (
      error.keyword === "anyOf" &&
      typeof error.schemaPath === "string" &&
      hasChildSchemaError(rawErrors, index, `${error.schemaPath}/anyOf/`)
    ) {
      continue;
    }
    if (
      error.keyword === "oneOf" &&
      typeof error.schemaPath === "string" &&
      Array.isArray(error.params?.passingSchemas) &&
      error.params.passingSchemas.length === 0 &&
      hasChildSchemaError(rawErrors, index, `${error.schemaPath}/oneOf/`)
    ) {
      continue;
    }
    return false;
  }
  return matchedDecodedRootType;
}

type RejectedTypeBranch = {
  schemaPath: string;
  instancePath: string;
};

function isUnderRejectedTypeBranch(
  schemaPath: string | undefined,
  instancePath: string,
  rejectedBranchPaths: readonly RejectedTypeBranch[],
): boolean {
  if (!schemaPath) {
    return false;
  }
  return rejectedBranchPaths.some(
    (branch) =>
      branch.instancePath === instancePath &&
      (schemaPath === branch.schemaPath || schemaPath.startsWith(`${branch.schemaPath}/`)),
  );
}

const UNION_ALTERNATIVE_PATH = /\/(?:anyOf|oneOf)\/\d+(?:\/allOf\/\d+)*(?:\/(?:const|enum))?$/u;

function isRejectedUnionAlternative(
  raw: TypeBoxValidationError,
  rejectedBranchPaths: readonly RejectedTypeBranch[],
): boolean {
  if (isUnderRejectedTypeBranch(raw.schemaPath, raw.instancePath ?? "", rejectedBranchPaths)) {
    return true;
  }
  return (
    (raw.keyword === "boolean" || raw.keyword === "const" || raw.keyword === "enum") &&
    typeof raw.schemaPath === "string" &&
    UNION_ALTERNATIVE_PATH.test(raw.schemaPath)
  );
}

function isZeroMatchUnionAggregate(raw: TypeBoxValidationError): boolean {
  if (raw.keyword === "anyOf") {
    return true;
  }
  return (
    raw.keyword === "oneOf" &&
    Array.isArray(raw.params?.passingSchemas) &&
    raw.params.passingSchemas.length === 0
  );
}

function unionAggregateKey(raw: TypeBoxValidationError): string | undefined {
  if (!isZeroMatchUnionAggregate(raw) || typeof raw.schemaPath !== "string") {
    return undefined;
  }
  return `${raw.instancePath ?? ""}:${raw.schemaPath}`;
}

const DIRECT_UNION_TYPE_PATH = /\/(?:anyOf|oneOf)\/\d+(?:\/allOf\/\d+)*$/u;

function prioritizeValidationErrors(
  errorEntries: readonly DetailedJsonSchemaValidationError[],
  evaluatedValue: unknown,
): readonly JsonSchemaValidationError[] {
  const valueTypes = resolveDecodedJsonTypes(evaluatedValue);
  if (valueTypes.length === 0 || errorEntries.length <= 1) {
    return errorEntries.map((entry) => entry.error);
  }
  const rejectedBranchPaths: RejectedTypeBranch[] = [];
  for (const entry of errorEntries) {
    const raw = entry.rawError;
    if (
      raw?.keyword === "type" &&
      typeof raw.schemaPath === "string" &&
      DIRECT_UNION_TYPE_PATH.test(raw.schemaPath)
    ) {
      rejectedBranchPaths.push({
        schemaPath: raw.schemaPath,
        instancePath: raw.instancePath ?? "",
      });
    }
  }
  // Demote a union aggregate only when one of its alternatives matched the
  // value's shape and produced a more specific descendant diagnostic.
  const resolvedUnionAggregates = new Set<string>();
  for (const entry of errorEntries) {
    const raw = entry.rawError;
    const aggregateKey = raw && unionAggregateKey(raw);
    if (!raw || !aggregateKey) {
      continue;
    }
    const alternativePrefix = `${raw.schemaPath}/${raw.keyword}/`;
    const aggregateInstancePath = raw.instancePath ?? "";
    const hasMatchedAlternative = errorEntries.some((candidate) => {
      const candidateRaw = candidate.rawError;
      if (candidateRaw?.schemaPath?.startsWith(alternativePrefix) !== true) {
        return false;
      }
      const candidateInstancePath = candidateRaw.instancePath ?? "";
      const sharesInstance =
        aggregateInstancePath === "" ||
        candidateInstancePath === aggregateInstancePath ||
        candidateInstancePath.startsWith(`${aggregateInstancePath}/`);
      return sharesInstance && !isRejectedUnionAlternative(candidateRaw, rejectedBranchPaths);
    });
    if (hasMatchedAlternative) {
      resolvedUnionAggregates.add(aggregateKey);
    }
  }
  const isSecondaryEntry = (entry: DetailedJsonSchemaValidationError): boolean => {
    const raw = entry.rawError;
    if (!raw) {
      return false;
    }
    if (isRejectedUnionAlternative(raw, rejectedBranchPaths)) {
      return true;
    }
    const aggregateKey = unionAggregateKey(raw);
    return aggregateKey !== undefined && resolvedUnionAggregates.has(aggregateKey);
  };
  const primary: JsonSchemaValidationError[] = [];
  const secondary: JsonSchemaValidationError[] = [];
  const seenPrimaryTexts = new Set<string>();
  for (const entry of errorEntries) {
    if (!isSecondaryEntry(entry) && !seenPrimaryTexts.has(entry.error.text)) {
      seenPrimaryTexts.add(entry.error.text);
      primary.push(entry.error);
    } else {
      secondary.push(entry.error);
    }
  }
  return [...primary, ...secondary];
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
    // Per-run collector contract: must be callable without discovery, and its
    // schema-dump description would only pollute the search index.
    catalogMode: "direct-only",
    displaySummary: "Record the collector result.",
    description: `Call exactly once as {"result": ...}, where result matches this JSON Schema: ${requestedSchema}`,
    // Runtime argument validation must reach execute so invalid attempts consume
    // the durable one-retry budget. Providers still require every tool property to
    // declare a JSON type before they will send the request.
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
          // The one-retry budget is spent, so this payload is not validated; the
          // reply must say so instead of presenting the earlier attempt's error
          // as a verdict on it.
          return jsonResult({
            status: "rejected",
            success: false,
            reason: "retry_budget_exhausted",
            error: `structured_output retry budget exhausted: this call was not evaluated and the run completes without a structured result. Last validation error: ${prior.schemaError}`,
          });
        }
        let validation: ReturnType<typeof validateJsonSchemaValueDetailed>;
        let evaluatedValue: unknown = (args as { result: unknown }).result;
        let evaluatedDecoded = false;
        try {
          const input = {
            schema: params.schema as JsonSchemaObject,
            cacheKey: `swarm-structured-output:${params.runId}`,
            value: evaluatedValue,
          };
          validation = validateJsonSchemaValueDetailed(input);
          // Preserve valid string results; decode only a rejected nested JSON string.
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
                evaluatedValue = decodedValue;
                evaluatedDecoded = true;
              }
            } catch {
              // Keep the original validation error when the string is not JSON.
            }
          }
        } catch (error) {
          throw new ToolInputError(
            `Invalid sessions_spawn outputSchema: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (validation.ok) {
          await commitState({ structured: validation.value, invalidAttempts: 0 });
          return jsonResult({ status: "recorded" });
        }
        const invalidAttempts = (prior?.invalidAttempts ?? 0) + 1;
        const prioritizedErrors = evaluatedDecoded
          ? prioritizeValidationErrors(validation.errorEntries, evaluatedValue)
          : validation.errors;
        const schemaError = prioritizedErrors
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
