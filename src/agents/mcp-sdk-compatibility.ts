import { isDeepStrictEqual } from "node:util";
import type {
  CallToolResult,
  GetPromptResult,
  ListResourceTemplatesResult,
  ListToolsResult,
  StandardSchemaV1,
} from "@modelcontextprotocol/client";
import {
  CallToolResultSchema as V2CallToolResultSchema,
  GetPromptResultSchema as V2GetPromptResultSchema,
  ListResourceTemplatesResultSchema as V2ListResourceTemplatesResultSchema,
  ListToolsResultSchema as V2ListToolsResultSchema,
} from "@modelcontextprotocol/core";
import {
  CallToolResultSchema,
  GetPromptResultSchema,
  ListResourceTemplatesResultSchema,
  ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { z } from "zod";

export class McpSdkCompatibilityError extends Error {
  readonly code = "MCP_SDK_RESULT_UNREPRESENTABLE";

  constructor(readonly method: string) {
    super(`MCP ${method} result cannot be represented losslessly by the current plugin SDK`);
    this.name = "McpSdkCompatibilityError";
  }
}

function normalizeTextContentCompatFields(value: unknown): unknown {
  if (isRecord(value) && Array.isArray(value.content)) {
    const hasCompatField = value.content.some(
      (block) =>
        isRecord(block) &&
        block.type === "text" &&
        (typeof block.mimeType === "string" || typeof block.description === "string"),
    );
    if (!hasCompatField) {
      return value;
    }
    return {
      ...value,
      content: value.content.map((block) => {
        if (
          isRecord(block) &&
          block.type === "text" &&
          (typeof block.mimeType === "string" || typeof block.description === "string")
        ) {
          const rest = { ...block };
          if (typeof rest.mimeType === "string") {
            delete rest.mimeType;
          }
          if (typeof rest.description === "string") {
            delete rest.description;
          }
          return rest;
        }
        return block;
      }),
    };
  }
  return value;
}

function preservesWireFields(wire: unknown, parsed: unknown): boolean {
  if (Array.isArray(wire)) {
    return (
      Array.isArray(parsed) &&
      wire.length === parsed.length &&
      wire.every((value, index) => preservesWireFields(value, parsed[index]))
    );
  }
  if (isRecord(wire)) {
    return (
      isRecord(parsed) &&
      Object.entries(wire).every(
        ([key, value]) => Object.hasOwn(parsed, key) && preservesWireFields(value, parsed[key]),
      )
    );
  }
  return Object.is(wire, parsed);
}

function losslessWireResultSchema<T>(
  method: string,
  schema: z.ZodType<T>,
  normalize?: (wire: unknown) => unknown,
): StandardSchemaV1<unknown, T> {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "openclaw",
      validate(wire: unknown) {
        const cleaned = normalize ? normalize(wire) : wire;
        const parsed = schema.safeParse(cleaned);
        if (!parsed.success) {
          return { issues: parsed.error.issues };
        }
        if (!preservesWireFields(cleaned, parsed.data)) {
          throw new McpSdkCompatibilityError(method);
        }
        return { value: parsed.data };
      },
    },
  };
}

export const mcpCallToolResultSchema = losslessWireResultSchema(
  "tools/call",
  V2CallToolResultSchema,
  normalizeTextContentCompatFields,
);
export const mcpToolCallOutcomeSchema: StandardSchemaV1<unknown, CallToolResult> = {
  "~standard": {
    ...mcpCallToolResultSchema["~standard"],
    validate: (wire) =>
      isRecord(wire) && wire.resultType === "task"
        ? { value: { content: [], ...wire } }
        : mcpCallToolResultSchema["~standard"].validate(wire),
  },
};
export const mcpListToolsResultSchema = losslessWireResultSchema(
  "tools/list",
  V2ListToolsResultSchema,
);
export const mcpListResourceTemplatesResultSchema = losslessWireResultSchema(
  "resources/templates/list",
  V2ListResourceTemplatesResultSchema,
);
export const mcpGetPromptResultSchema = losslessWireResultSchema(
  "prompts/get",
  V2GetPromptResultSchema,
);

function legacyResult<T>(method: string, schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success || !isDeepStrictEqual(value, parsed.data)) {
    throw new McpSdkCompatibilityError(method);
  }
  return parsed.data;
}

export function toLegacyMcpCallToolResult(value: CallToolResult) {
  return legacyResult("tools/call", CallToolResultSchema, value);
}

export function toLegacyMcpListToolsResult(value: ListToolsResult) {
  return legacyResult("tools/list", ListToolsResultSchema, value);
}

export function toLegacyMcpListResourceTemplatesResult(value: ListResourceTemplatesResult) {
  return legacyResult("resources/templates/list", ListResourceTemplatesResultSchema, value);
}

export function toLegacyMcpGetPromptResult(value: GetPromptResult) {
  return legacyResult("prompts/get", GetPromptResultSchema, value);
}
