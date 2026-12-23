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

/**
 * Some MCP servers (e.g. AWeber) send `mimeType` on text content blocks.
 * Neither v1 nor v2 TextContent Zod schemas declare mimeType, so Zod strips
 * it during safeParse, but preservesWireFields detects the mismatch.
 * Tolerate a string mimeType on text content blocks by removing it before
 * validation. Non-string mimeType values still fail validation normally.
 */
function normalizeTextContentMimeType(value: unknown): unknown {
  if (isRecord(value) && Array.isArray(value.content)) {
    const hasTextMimeType = value.content.some(
      (block) =>
        isRecord(block) &&
        block.type === "text" &&
        typeof (block as Record<string, unknown>).mimeType === "string",
    );
    if (!hasTextMimeType) {
      return value;
    }
    return {
      ...value,
      content: value.content.map((block) => {
        if (
          isRecord(block) &&
          block.type === "text" &&
          typeof (block as Record<string, unknown>).mimeType === "string"
        ) {
          const { mimeType: _, ...rest } = block as Record<string, unknown>;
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
  normalizeTextContentMimeType,
);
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
