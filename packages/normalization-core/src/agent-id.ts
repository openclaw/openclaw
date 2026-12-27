import { err, ok, type Result } from "./result.js";

const DEFAULT_AGENT_ID = "main";
const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const INVALID_CHARS_RE = /[^a-z0-9_-]+/g;
const LEADING_DASH_RE = /^-+/;

function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));
}

export function normalizeAgentId(value: string | undefined | null): string {
  const result = normalizeAgentIdStrict(value);
  return result.ok ? result.value : DEFAULT_AGENT_ID;
}

export function normalizeAgentIdStrict(
  value: string | undefined | null,
): Result<string, "unrepresentable"> {
  const trimmed = (value ?? "").trim();
  const normalized = trimmed.toLowerCase();
  if (VALID_ID_RE.test(trimmed)) {
    return ok(normalized);
  }
  const dashed = normalized.replace(INVALID_CHARS_RE, "-").replace(LEADING_DASH_RE, "");
  let end = dashed.length;
  while (end > 0 && dashed[end - 1] === "-") {
    end -= 1;
  }
  const agentId = dashed.slice(0, Math.min(end, 64));
  return agentId ? ok(agentId) : err("unrepresentable");
}

/**
 * Selects an already-configured agent, so the input must identify that id without
 * being rewritten. Only ASCII case and surrounding whitespace may differ: lenient
 * normalization drops, replaces, or truncates characters (U+212A KELVIN SIGN lowercases
 * to "k", "ops 中文" becomes "ops"), which would silently target another agent.
 */
export function normalizeAgentIdSelectorStrict(
  value: string | undefined | null,
): Result<string, "unrepresentable"> {
  const selector = asciiLowercase((value ?? "").trim());
  const result = normalizeAgentIdStrict(selector);
  return result.ok && result.value === selector ? result : err("unrepresentable");
}

export function isValidAgentId(value: string | undefined | null): boolean {
  const trimmed = (value ?? "").trim();
  return Boolean(trimmed) && VALID_ID_RE.test(trimmed);
}
