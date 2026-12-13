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

const UNION_BRANCH_SEGMENT = /\/(anyOf|oneOf)\/(\d+)(?=\/|$)/g;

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

function isFieldValidationError(entry: DetailedJsonSchemaValidationError): boolean {
  return (
    (entry.error.valuePath?.length ?? 0) > 0 ||
    entry.error.additionalProperty !== undefined ||
    (entry.rawError?.instancePath ?? "") !== ""
  );
}

function collectUnionFieldBranches(
  errorEntries: readonly DetailedJsonSchemaValidationError[],
): Map<string, Set<string>> {
  const branchesByUnion = new Map<string, Set<string>>();
  for (const entry of errorEntries) {
    const schemaPath = entry.rawError?.schemaPath;
    if (!isFieldValidationError(entry) || typeof schemaPath !== "string") {
      continue;
    }
    for (const match of schemaPath.matchAll(UNION_BRANCH_SEGMENT)) {
      if (match.index !== undefined && match[1] && match[2]) {
        const unionPrefix = `${schemaPath.slice(0, match.index)}/${match[1]}`;
        const branches = branchesByUnion.get(unionPrefix) ?? new Set<string>();
        branches.add(match[2]);
        branchesByUnion.set(unionPrefix, branches);
      }
    }
  }
  return branchesByUnion;
}

function isInSiblingUnionBranch(
  schemaPath: string,
  fieldBranchesByUnion: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  for (const match of schemaPath.matchAll(UNION_BRANCH_SEGMENT)) {
    if (match.index !== undefined && match[1] && match[2]) {
      const activeBranches = fieldBranchesByUnion.get(
        `${schemaPath.slice(0, match.index)}/${match[1]}`,
      );
      if (activeBranches && !activeBranches.has(match[2])) {
        return true;
      }
    }
  }
  return false;
}

function isDemotableUnionAlternativeEntry(
  entry: DetailedJsonSchemaValidationError,
  fieldBranchesByUnion: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const raw = entry.rawError;
  if (!raw || isFieldValidationError(entry)) {
    return false;
  }
  const schemaPath = typeof raw.schemaPath === "string" ? raw.schemaPath : "";
  if (
    (raw.keyword === "anyOf" && fieldBranchesByUnion.has(`${schemaPath}/anyOf`)) ||
    (raw.keyword === "oneOf" &&
      Array.isArray(raw.params?.passingSchemas) &&
      raw.params.passingSchemas.length === 0 &&
      fieldBranchesByUnion.has(`${schemaPath}/oneOf`))
  ) {
    return true;
  }
  return isInSiblingUnionBranch(schemaPath, fieldBranchesByUnion);
}

function orderValidationErrors(
  errorEntries: readonly DetailedJsonSchemaValidationError[],
  usedDecoded: boolean,
): readonly JsonSchemaValidationError[] {
  if (!usedDecoded || errorEntries.length <= 1) {
    return errorEntries.map((entry) => entry.error);
  }
  const fieldBranchesByUnion = collectUnionFieldBranches(errorEntries);
  if (fieldBranchesByUnion.size === 0) {
    return errorEntries.map((entry) => entry.error);
  }
  const primary: JsonSchemaValidationError[] = [];
  const demoted: JsonSchemaValidationError[] = [];
  const seenPrimaryTexts = new Set<string>();
  for (const entry of errorEntries) {
    if (
      !isDemotableUnionAlternativeEntry(entry, fieldBranchesByUnion) &&
      !seenPrimaryTexts.has(entry.error.text)
    ) {
      seenPrimaryTexts.add(entry.error.text);
      primary.push(entry.error);
    } else {
      demoted.push(entry.error);
    }
  }
  return [...primary, ...demoted];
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
    description: `Call exactly once as {"result": ...}, where result matches this JSON Schema: ${requestedSchema}`,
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
        let usedDecoded = false;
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
                usedDecoded = true;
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
          return jsonResult({ status: "recorded" });
        }
        const invalidAttempts = (prior?.invalidAttempts ?? 0) + 1;
        const schemaError = orderValidationErrors(validation.errorEntries, usedDecoded)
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
