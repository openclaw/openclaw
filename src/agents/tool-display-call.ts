import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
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

export function readCatalogToolIdentity(details: unknown) {
  const entry = asOptionalRecord(asOptionalRecord(details)?.tool);
  const id = entry?.id;
  const name = entry?.name;
  const source = entry?.source;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    !name.trim() ||
    (source !== "openclaw" && source !== "mcp" && source !== "client") ||
    !id.startsWith(`${source}:`) ||
    !id.endsWith(`:${name}`) ||
    id.length <= source.length + name.length + 2
  ) {
    return undefined;
  }
  return { id, name, source };
}

export function readDispatchedCommand(name: string, result: unknown) {
  if (!isToolCallDispatcherName(name)) {
    return undefined;
  }
  const details = asOptionalRecord(asOptionalRecord(result)?.details);
  const target = readCatalogToolIdentity(details);
  const command = target?.name;
  if (command !== "exec" && command !== "bash" && command !== "process") {
    return undefined;
  }
  const id = `openclaw:core:${command}`;
  if (target?.id !== id || target.source !== "openclaw") {
    return undefined;
  }
  return { id, name: command, result: details?.result };
}

export function isFailedCommandExit(details: Record<string, unknown> | undefined): boolean {
  return (
    details?.status === "completed" &&
    details.exitReason !== "manual-cancel" &&
    typeof details.exitCode === "number" &&
    Number.isFinite(details.exitCode) &&
    details.exitCode !== 0
  );
}

export function isProcessPollResultDetails(details: Record<string, unknown> | undefined): boolean {
  return Boolean(
    details &&
    (details.status === "running" || details.status === "completed") &&
    ((details.persistedDetailsTruncated === true && details.nativeOperation === "process.poll") ||
      (typeof details.sessionId === "string" &&
        (typeof details.aggregated === "string" ||
          (details.persistedDetailsTruncated === true &&
            Array.isArray(details.originalDetailKeys) &&
            details.originalDetailKeys.includes("aggregated"))))),
  );
}

export function compactCommandResultDetails(
  name: string,
  result: unknown,
  dispatched = readDispatchedCommand(name, result),
) {
  const command = dispatched?.name ?? name;
  if (command !== "exec" && command !== "bash" && command !== "process") {
    return undefined;
  }
  const details = asOptionalRecord(asOptionalRecord(dispatched?.result ?? result)?.details);
  const status = details?.status;
  const code = details?.exitCode;
  const poll = command === "process" && isProcessPollResultDetails(details);
  const exited = typeof code === "number" && Number.isFinite(code);
  const tool = dispatched
    ? { id: dispatched.id, name: dispatched.name, source: "openclaw" }
    : undefined;
  if (
    tool &&
    (status === "approval-pending" || status === "approval-unavailable" || status === "skipped")
  ) {
    const steering = status === "skipped" && details?.deniedReason === "steering";
    const outcome = steering ? { status, deniedReason: "steering" } : { status };
    return { tool, result: { details: outcome } };
  }
  if (status === "blocked") {
    return tool ? { tool, status } : { status };
  }
  if (!poll && !(status === "completed" && exited) && !(dispatched && status === "failed")) {
    return tool ? { tool } : undefined;
  }
  const summary = {
    status,
    ...(exited ? { exitCode: code } : {}),
    ...(details?.exitReason === "manual-cancel" || details?.exitReason === "exit"
      ? { exitReason: details.exitReason }
      : {}),
    ...(poll ? { persistedDetailsTruncated: true, nativeOperation: "process.poll" } : {}),
  };
  return tool ? { tool, result: { details: summary } } : summary;
}

export function stripOpenClawMcpToolPrefix(toolName: string): string {
  return toolName.startsWith(OPENCLAW_MCP_TOOL_PREFIX)
    ? toolName.slice(OPENCLAW_MCP_TOOL_PREFIX.length)
    : toolName.startsWith(GEMINI_OPENCLAW_MCP_TOOL_PREFIX)
      ? toolName.slice(GEMINI_OPENCLAW_MCP_TOOL_PREFIX.length)
      : toolName;
}

export function unwrapToolCallForDisplay<Name extends string | undefined>(call: {
  name: Name;
  args?: unknown;
}): { name: Name | string; args?: unknown } {
  const name = call.name === undefined ? call.name : stripOpenClawMcpToolPrefix(call.name);
  const args = asOptionalRecord(call.args);
  const id = typeof args?.id === "string" ? args.id.trim() : undefined;
  if (!TOOL_CALL_DISPLAY_NAMES.has(name?.trim().toLowerCase() ?? "") || !id) {
    return name === call.name ? call : { name, args: call.args };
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
