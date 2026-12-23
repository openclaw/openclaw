import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import type { McpCatalogTool } from "./agent-bundle-mcp-catalog.types.js";

const TOOL_NAME_SAFE_RE = /[^A-Za-z0-9_-]/g;
export const TOOL_NAME_SEPARATOR = "__";
const TOOL_NAME_MAX_PREFIX = 30;
const TOOL_NAME_MAX_TOTAL = 64;

export function compareMcpCatalogTools(left: McpCatalogTool, right: McpCatalogTool): number {
  return (
    left.safeServerName.localeCompare(right.safeServerName) ||
    left.toolName.localeCompare(right.toolName) ||
    left.serverName.localeCompare(right.serverName)
  );
}

export function mcpCatalogToolsSignature(tools: readonly McpCatalogTool[]): string {
  return JSON.stringify(
    tools.map((tool) => [
      tool.serverName,
      tool.safeServerName,
      tool.toolName,
      tool.title ?? "",
      tool.description ?? "",
      tool.fallbackDescription,
      tool.inputSchema,
      tool.uiResourceUri ?? "",
      tool.uiVisibility ?? null,
    ]),
  );
}

export function sanitizeNodeIdFragment(value: string): string {
  const fragment = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  if (!fragment) {
    return "node";
  }
  return /^[a-z]/.test(fragment) ? fragment : `node_${fragment}`.slice(0, 32);
}

function sanitizeToolFragment(raw: string, fallback: string, maxChars?: number): string {
  const cleaned = raw.trim().replace(TOOL_NAME_SAFE_RE, "-");
  const normalized = cleaned || fallback;
  const providerSafe = /^[A-Za-z]/.test(normalized) ? normalized : `${fallback}-${normalized}`;
  if (!maxChars) {
    return providerSafe;
  }
  return providerSafe.length > maxChars ? providerSafe.slice(0, maxChars) : providerSafe;
}

export function sanitizeServerName(raw: string, usedNames: Set<string>): string {
  const base = sanitizeToolFragment(raw, "mcp", TOOL_NAME_MAX_PREFIX);
  let candidate = base;
  let n = 2;
  while (usedNames.has(normalizeLowercaseStringOrEmpty(candidate))) {
    const suffix = `-${n}`;
    candidate = `${base.slice(0, Math.max(1, TOOL_NAME_MAX_PREFIX - suffix.length))}${suffix}`;
    n += 1;
  }
  usedNames.add(normalizeLowercaseStringOrEmpty(candidate));
  return candidate;
}

export function assignSafeServerNames(serverNames: Iterable<string>): Map<string, string> {
  const usedNames = new Set<string>();
  const assignments = new Map<string, string>();
  for (const serverName of serverNames) {
    assignments.set(serverName, sanitizeServerName(serverName, usedNames));
  }
  return assignments;
}

export function normalizeReservedToolNames(names?: Iterable<string>): Set<string> {
  return new Set(
    Array.from(names ?? [], (name) => normalizeOptionalLowercaseString(name)).filter(
      (name): name is string => Boolean(name),
    ),
  );
}

export function safeToolNameCandidate(params: {
  serverName: string;
  toolName: string;
  attempt: number;
}): string {
  const maxToolChars = Math.max(
    1,
    TOOL_NAME_MAX_TOTAL - params.serverName.length - TOOL_NAME_SEPARATOR.length,
  );
  const baseToolName =
    sanitizeToolFragment(params.toolName, "tool").slice(0, maxToolChars) || "tool";
  const suffix = params.attempt > 1 ? `-${params.attempt}` : "";
  const candidateToolName = suffix
    ? `${baseToolName.slice(0, Math.max(1, maxToolChars - suffix.length))}${suffix}`
    : baseToolName;
  return `${params.serverName}${TOOL_NAME_SEPARATOR}${candidateToolName}`;
}

export function buildSafeToolName(params: {
  serverName: string;
  toolName: string;
  reservedNames: Set<string>;
}): string {
  let attempt = 1;
  let candidate = safeToolNameCandidate({ ...params, attempt });
  while (params.reservedNames.has(normalizeLowercaseStringOrEmpty(candidate))) {
    attempt += 1;
    candidate = safeToolNameCandidate({ ...params, attempt });
  }
  return candidate;
}
