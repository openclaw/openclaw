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
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { z } from "zod";

export class McpSdkCompatibilityError extends Error {
  readonly code = "MCP_SDK_RESULT_UNREPRESENTABLE";

  constructor(readonly method: string) {
    super(
      `MCP ${method} result has an unsupported shape. Check the MCP server version and its result or schema.`,
    );
    this.name = "McpSdkCompatibilityError";
  }
}

export const mcpCallToolResultSchema = V2CallToolResultSchema;
export const mcpToolCallOutcomeSchema: StandardSchemaV1<unknown, CallToolResult> = {
  "~standard": {
    ...mcpCallToolResultSchema["~standard"],
    validate: (wire) =>
      isRecord(wire) && wire.resultType === "task"
        ? { value: { content: [], ...wire } }
        : mcpCallToolResultSchema["~standard"].validate(wire),
  },
};
export const mcpListToolsResultSchema = V2ListToolsResultSchema;
export const mcpListResourceTemplatesResultSchema = V2ListResourceTemplatesResultSchema;
export const mcpGetPromptResultSchema = V2GetPromptResultSchema;

function legacyResult<T>(method: string, schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new McpSdkCompatibilityError(method);
  }
  return parsed.data;
}

function moveNonObjectStructuredContentToText(value: CallToolResult): CallToolResult {
  const { structuredContent, ...result } = value;
  if (structuredContent === undefined || isRecord(structuredContent)) {
    return value;
  }
  const expected = stableStringify(structuredContent);
  const mirrored = result.content.some((block) => {
    if (block.type !== "text") {
      return false;
    }
    try {
      return stableStringify(JSON.parse(block.text)) === expected;
    } catch {
      return false;
    }
  });
  return mirrored
    ? result
    : {
        ...result,
        content: [...result.content, { type: "text", text: JSON.stringify(structuredContent) }],
      };
}

export function toLegacyMcpCallToolResult(value: CallToolResult) {
  return legacyResult(
    "tools/call",
    CallToolResultSchema,
    moveNonObjectStructuredContentToText(value),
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
