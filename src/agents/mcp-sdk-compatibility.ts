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
): StandardSchemaV1<unknown, T> {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "openclaw",
      validate(wire: unknown) {
        const parsed = schema.safeParse(wire);
        if (!parsed.success) {
          return { issues: parsed.error.issues };
        }
        if (!preservesWireFields(wire, parsed.data)) {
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

/**
 * The 2026-07-28 protocol era allows any JSON value as `structuredContent`; the v1 plugin SDK
 * accepts only an object. When a text block already carries the same value as JSON (the
 * backwards-compatible mirror servers such as GitHub send), dropping the duplicate loses nothing.
 */
function withoutMirroredNonObjectStructuredContent(value: CallToolResult): CallToolResult {
  const { structuredContent, ...rest } = value as CallToolResult & { structuredContent?: unknown };
  if (structuredContent === undefined || isRecord(structuredContent)) {
    return value;
  }
  const mirrored = rest.content.some((block) => {
    if (block.type !== "text") {
      return false;
    }
    try {
      return isDeepStrictEqual(JSON.parse(block.text), structuredContent);
    } catch {
      return false;
    }
  });
  return mirrored ? (rest as CallToolResult) : value;
}

export function toLegacyMcpCallToolResult(value: CallToolResult) {
  return legacyResult(
    "tools/call",
    CallToolResultSchema,
    withoutMirroredNonObjectStructuredContent(value),
  );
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
