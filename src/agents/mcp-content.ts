import type { GetPromptResult } from "@modelcontextprotocol/client";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isTextContentBlock } from "./content-blocks.js";
import { createMcpStructuredContentMirrorMatcher } from "./mcp-structured-mirror.js";
import type { AgentToolResult } from "./runtime/index.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { isToolResultError } from "./tool-result-error.js";
import { toToolSearchJsonSafe } from "./tool-search-json.js";

type McpAgentContentBlock = AgentToolResult<unknown>["content"][number];

const structuredContentPrefix = /^structuredContent:\r?\n/;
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

export function addMcpReadReferences(
  result: AgentToolResult<unknown>,
  remember: (text: string) => string | undefined,
  wholeResult = false,
) {
  const source = mcpCodeModeGuestResults.get(result);
  if (
    !isRecord(source) ||
    !Array.isArray(source.content) ||
    source.isError ||
    isToolResultError(result) ||
    readToolExecutionRefusal(result)
  ) {
    return result;
  }
  const refs: McpAgentContentBlock[] = [];
  let blocks: unknown[] =
    wholeResult && isRecord(source.structuredContent)
      ? [{ type: "text", text: JSON.stringify(source.structuredContent) }]
      : source.content;
  if (wholeResult && blocks.length > 1 && blocks.every(isTextContentBlock)) {
    blocks = blocks.filter((block) => structuredContentPrefix.test(block.text));
  }
  if (wholeResult && blocks.length !== 1) {
    return result;
  }
  for (const [index, block] of blocks.entries()) {
    if (!isTextContentBlock(block) || !block.text) {
      continue;
    }
    let structured: unknown;
    if (wholeResult && !isRecord(source.structuredContent)) {
      try {
        structured = JSON.parse(block.text.replace(structuredContentPrefix, ""));
      } catch {
        return result;
      }
      if (!isRecord(structured)) {
        return result;
      }
    }
    const readRef = remember(block.text);
    if (readRef && structured) {
      const envelope = { structuredContent: structured, readRef };
      result.content = [{ type: "text", text: JSON.stringify(envelope) }];
      return setMcpCodeModeGuestResult(result, { ...source, ...envelope });
    }
    if (readRef) {
      refs.push({ type: "text", text: JSON.stringify({ readRef, index }) });
    }
  }
  if (!wholeResult && !refs.length && isRecord(source.structuredContent)) {
    const readRef = remember(JSON.stringify(source.structuredContent));
    if (readRef) {
      refs.push({ type: "text", text: JSON.stringify({ readRef }) });
    }
  }
  if (refs.length) {
    result.content = [...result.content, ...refs];
    mcpCodeModeGuestResults.set(result, { ...source, content: [...source.content, ...refs] });
  }
  return result;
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

function projectMcpCallToolResultContent(
  sourceContent: unknown[],
  structuredContent: unknown,
): { content: AgentToolResult<unknown>["content"]; unprojectable?: true } {
  if (isRecord(structuredContent)) {
    try {
      const isStructuredMirror = createMcpStructuredContentMirrorMatcher(structuredContent);
      const structuredJson = JSON.stringify(JSON.parse(stableStringify(structuredContent)));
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
