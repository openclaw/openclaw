import type { GetPromptResult } from "@modelcontextprotocol/client";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createMcpStructuredContentMirrorMatcher } from "./mcp-structured-mirror.js";
import type { AgentToolResult } from "./runtime/index.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { isToolResultError } from "./tool-result-error.js";
import { toToolSearchJsonSafe } from "./tool-search-json.js";

type McpAgentContentBlock = AgentToolResult<unknown>["content"][number];

const mcpCodeModeGuestResults = new WeakMap<AgentToolResult<unknown>, unknown>();

export function setMcpCodeModeGuestResult(
  result: AgentToolResult<unknown>,
  value: unknown,
): AgentToolResult<unknown> {
  mcpCodeModeGuestResults.set(result, value);
  return result;
}

export function setMcpCodeModeGuestResultFromAgentResult(
  result: AgentToolResult<unknown>,
): AgentToolResult<unknown> {
  return setMcpCodeModeGuestResult(result, {
    content: result.content,
    isError: readToolExecutionRefusal(result) !== undefined || isToolResultError(result),
  });
}

export function peekMcpCodeModeGuestResult(result: AgentToolResult<unknown>): unknown {
  return mcpCodeModeGuestResults.has(result)
    ? toToolSearchJsonSafe(mcpCodeModeGuestResults.get(result))
    : undefined;
}

export function transferMcpCodeModeGuestResult(
  source: AgentToolResult<unknown>,
  target: AgentToolResult<unknown>,
): AgentToolResult<unknown> {
  if (mcpCodeModeGuestResults.has(source)) {
    mcpCodeModeGuestResults.set(target, mcpCodeModeGuestResults.get(source));
    mcpCodeModeGuestResults.delete(source);
  }
  return target;
}

export function consumeMcpCodeModeGuestResult(result: AgentToolResult<unknown>): unknown {
  const value = mcpCodeModeGuestResults.get(result);
  if (!mcpCodeModeGuestResults.delete(result)) {
    return undefined;
  }
  const safe = toToolSearchJsonSafe(value);
  if (isRecord(safe)) {
    delete safe._meta;
  }
  return safe;
}

export function projectMcpJsonAgentToolResult(params: {
  serverName: string;
  operation: string;
  value: unknown;
}): AgentToolResult<unknown> {
  const publicValue = toToolSearchJsonSafe(
    params.operation === "resources_list" && Array.isArray(params.value)
      ? { resources: params.value }
      : params.operation === "prompts_list" && Array.isArray(params.value)
        ? { prompts: params.value }
        : params.value,
  );
  if (isRecord(publicValue)) {
    delete publicValue._meta;
  }
  const result: AgentToolResult<unknown> = {
    content: [
      {
        type: "text",
        text: JSON.stringify(publicValue),
      },
    ],
    details: {
      mcpServer: params.serverName,
      mcpOperation: params.operation,
      untrustedMcpOutput: true,
    },
  };
  return setMcpCodeModeGuestResult(result, publicValue);
}

function stringifyMcpContent(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function mcpContentBlockToAgentContent(block: unknown): McpAgentContentBlock {
  if (!isRecord(block)) {
    return { type: "text", text: stringifyMcpContent(block) };
  }
  switch (block.type) {
    case "text":
      if (typeof block.text === "string") {
        return { type: "text", text: block.text };
      }
      break;
    case "image":
      if (typeof block.data === "string" && typeof block.mimeType === "string") {
        return { type: "image", data: block.data, mimeType: block.mimeType };
      }
      break;
    case "audio":
      if (typeof block.mimeType === "string") {
        return { type: "text", text: `[audio ${block.mimeType}]` };
      }
      break;
    case "resource_link": {
      if (typeof block.uri !== "string") {
        break;
      }
      const label =
        typeof block.title === "string"
          ? block.title
          : typeof block.name === "string"
            ? block.name
            : undefined;
      return { type: "text", text: label ? `[${label}] ${block.uri}` : block.uri };
    }
    case "resource": {
      if (!isRecord(block.resource) || typeof block.resource.uri !== "string") {
        break;
      }
      const text = typeof block.resource.text === "string" ? block.resource.text : undefined;
      return { type: "text", text: text ?? block.resource.uri };
    }
  }
  return { type: "text", text: stringifyMcpContent(block) };
}

const NON_PLAIN_JSON = Symbol("non-plain-json");

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalizePlainJson(value: unknown, stack: WeakSet<object>): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : NON_PLAIN_JSON;
  }
  if (typeof value !== "object") {
    return NON_PLAIN_JSON;
  }
  if (stack.has(value)) {
    return NON_PLAIN_JSON;
  }
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      let changed = false;
      const out: unknown[] = [];
      for (const item of value) {
        const normalized = canonicalizePlainJson(item, stack);
        if (normalized === NON_PLAIN_JSON) {
          return NON_PLAIN_JSON;
        }
        if (normalized !== item) {
          changed = true;
        }
        out.push(normalized);
      }
      return changed ? out : value;
    }
    if (!isPlainJsonRecord(value)) {
      return NON_PLAIN_JSON;
    }
    const keys = Object.keys(value);
    let alreadySorted = true;
    for (let i = 1; i < keys.length; i += 1) {
      if (keys[i - 1]! > keys[i]!) {
        alreadySorted = false;
        break;
      }
    }
    const orderedKeys = alreadySorted
      ? keys
      : keys.toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    let changed = !alreadySorted;
    const normalizedValues: unknown[] = [];
    for (const key of orderedKeys) {
      const raw = value[key];
      const normalized = canonicalizePlainJson(raw, stack);
      if (normalized === NON_PLAIN_JSON) {
        return NON_PLAIN_JSON;
      }
      if (normalized !== raw) {
        changed = true;
      }
      normalizedValues.push(normalized);
    }
    if (!changed) {
      return value;
    }
    const sortedRecord: Record<string, unknown> = Object.create(null);
    for (let i = 0; i < orderedKeys.length; i += 1) {
      sortedRecord[orderedKeys[i]!] = normalizedValues[i];
    }
    return sortedRecord;
  } finally {
    stack.delete(value);
  }
}

function projectMcpCallToolResultContent(
  sourceContent: unknown[],
  structuredContent: unknown,
): { content: AgentToolResult<unknown>["content"]; unprojectable?: true } {
  if (isRecord(structuredContent)) {
    try {
      const canonical = canonicalizePlainJson(structuredContent, new WeakSet());
      const structuredJson =
        canonical !== NON_PLAIN_JSON
          ? JSON.stringify(canonical)
          : JSON.stringify(JSON.parse(stableStringify(structuredContent)));
      const isStructuredMirror = createMcpStructuredContentMirrorMatcher(
        structuredContent,
        canonical !== NON_PLAIN_JSON ? structuredJson : undefined,
      );
      const structuredText = `structuredContent:\n${structuredJson}`;
      return {
        content: [
          { type: "text", text: structuredText },
          ...sourceContent
            .filter(
              (block) =>
                !isRecord(block) ||
                block.type !== "text" ||
                typeof block.text !== "string" ||
                !isStructuredMirror(block.text),
            )
            .map(mcpContentBlockToAgentContent),
        ],
      };
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      return {
        content: [
          {
            type: "text",
            text: "structuredContent was too deeply nested to project. Ask the MCP server for a flatter result or query a specific field.",
          },
          ...sourceContent.map(mcpContentBlockToAgentContent),
        ],
        unprojectable: true,
      };
    }
  }
  return { content: sourceContent.map(mcpContentBlockToAgentContent) };
}

export function projectMcpCallToolResult(
  result: { content?: unknown; structuredContent?: unknown; isError?: unknown },
  details: Record<string, unknown> = {},
): AgentToolResult<unknown> {
  const sourceContent = Array.isArray(result.content) ? result.content : [];
  const projectedContent = projectMcpCallToolResultContent(sourceContent, result.structuredContent);
  const unprojectable = projectedContent.unprojectable === true;
  const isError = result.isError === true || unprojectable;
  const content = projectedContent.content;
  const projected: AgentToolResult<unknown> = {
    content:
      content.length > 0
        ? content
        : [
            {
              type: "text",
              text: isError
                ? "MCP tool failed without returning content."
                : "MCP tool completed without returning content.",
            },
          ],
    details: {
      ...details,
      ...(result.structuredContent !== undefined && !unprojectable
        ? { structuredContent: result.structuredContent }
        : {}),
      ...(isError ? { status: "error" } : {}),
    },
  };
  return setMcpCodeModeGuestResult(projected, {
    content: unprojectable ? projected.content : sourceContent,
    ...(result.structuredContent !== undefined && !unprojectable
      ? { structuredContent: result.structuredContent }
      : {}),
    ...(typeof result.isError === "boolean" || unprojectable ? { isError } : {}),
  });
}

export function projectMcpGetPromptResult(
  result: GetPromptResult,
  details: Record<string, unknown>,
): AgentToolResult<unknown> {
  const content = result.messages.flatMap(({ role, content: block }) => [
    { type: "text", text: `${role}:` },
    block,
  ]);
  if (result.description !== undefined) {
    content.unshift({ type: "text", text: result.description });
  }
  return setMcpCodeModeGuestResult(
    projectMcpCallToolResult({ content }, details),
    toToolSearchJsonSafe(result),
  );
}
