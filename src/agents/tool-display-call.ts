import { safeParseJsonRecord } from "@openclaw/normalization-core";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
  isRecord,
} from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";

export function execNodeLabel(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const id = sanitizeTerminalText(value).trim();
  if (id.startsWith("ssh:")) {
    try {
      return `SSH · ${sliceUtf16Safe(sanitizeTerminalText(decodeURIComponent(id.slice(4))), 0, 48)}`;
    } catch {
      return undefined;
    }
  }
  return sliceUtf16Safe(id, 0, 64);
}

const TOOL_CALL_DISPLAY_NAMES = new Set(["dispatch_action", "tool_call"]);

const OPENCLAW_MCP_TOOL_PREFIX = "mcp__openclaw__";
const GEMINI_OPENCLAW_MCP_TOOL_PREFIX = "mcp_openclaw_";

export function isToolCallDispatcherName(name: string | undefined): boolean {
  return TOOL_CALL_DISPLAY_NAMES.has(
    stripOpenClawMcpToolPrefix(name ?? "")
      .trim()
      .toLowerCase(),
  );
}

export function stripOpenClawMcpToolPrefix(toolName: string): string {
  return toolName.startsWith(OPENCLAW_MCP_TOOL_PREFIX)
    ? toolName.slice(OPENCLAW_MCP_TOOL_PREFIX.length)
    : toolName.startsWith(GEMINI_OPENCLAW_MCP_TOOL_PREFIX)
      ? toolName.slice(GEMINI_OPENCLAW_MCP_TOOL_PREFIX.length)
      : toolName;
}

export function resolveExecTitle(args: unknown): string | undefined {
  const title = asOptionalObjectRecord(args)?.title;
  if (typeof title !== "string") {
    return undefined;
  }
  const text = sanitizeTerminalText(title.replace(/\s+/gu, " ")).trim();
  return sliceUtf16Safe(text, 0, 120) || undefined;
}

export function unwrapToolCallForDisplay<Name extends string | undefined>(call: {
  name: Name;
  args?: unknown;
  details?: unknown;
}): { name: Name | string; args?: unknown } {
  const name = call.name === undefined ? call.name : stripOpenClawMcpToolPrefix(call.name);
  const display = name === call.name ? call : { name, args: call.args };
  if (!TOOL_CALL_DISPLAY_NAMES.has(name?.trim().toLowerCase() ?? "")) {
    return display;
  }
  if (call.args == null) {
    const receipt = asOptionalRecord(call.details);
    const tool = asOptionalRecord(receipt?.tool)?.name;
    const result = asOptionalRecord(receipt?.result);
    return typeof tool === "string" && tool.trim() && isRecord(result?.details)
      ? { name: stripOpenClawMcpToolPrefix(tool.trim()) }
      : display;
  }
  const args = asOptionalRecord(call.args);
  const id = typeof args?.id === "string" ? args.id.trim() : "";
  if (!id) {
    return display;
  }
  const innerArgs = args?.args;
  const prototype = isRecord(innerArgs) ? Object.getPrototypeOf(innerArgs) : undefined;
  return {
    name: id.match(/^(?:openclaw|mcp|client):[^:]+:(.+)$/u)?.[1] ?? id,
    args: prototype === Object.prototype || prototype === null ? innerArgs : {},
  };
}

export function unwrapToolResultTextForDisplay(text: string): string {
  const parsed = text.trimStart().startsWith("{") ? safeParseJsonRecord(text) : undefined;
  const content = asOptionalRecord(parsed?.result)?.content;
  if (!isRecord(parsed?.tool) || !Array.isArray(content)) {
    return text;
  }
  return content
    .flatMap((block) => {
      const item = asOptionalRecord(block);
      return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
    })
    .join("\n");
}
