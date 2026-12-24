import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export const DEFAULT_MAIN_KEY = "main";

const INCOGNITO_SESSION_RE =
  /^\s*agent:[^:]+:(?:dashboard|subagent|internal-session-effects):incognito-[^:]*[^\s:]\s*$/i;

// Routing needs only opaque-ID syntax; keep normalization caches out of this module.
const MATRIX_DM_THREAD_KEY_PATTERN =
  /^(?:agent:[^:]+:)*(?:[^:]+|(?:matrix:(?:[^:]+:)?)?direct:.+):thread:(\$.+)$/i;

export function matrixDmThreadEventId(sessionKey: string): string | undefined {
  return MATRIX_DM_THREAD_KEY_PATTERN.exec(sessionKey)?.[1];
}

export function isIncognitoSessionKey(sessionKey: string | undefined | null): boolean {
  return Boolean(sessionKey && INCOGNITO_SESSION_RE.test(sessionKey));
}

export type ParsedAgentSessionKey = {
  agentId: string;
  rest: string;
};

export function parseAgentSessionKeyParts(sessionKey: string): ParsedAgentSessionKey | null {
  if (!sessionKey.startsWith("agent:") && sessionKey.slice(0, 6).toLowerCase() !== "agent:") {
    return null;
  }
  const agentIdEnd = sessionKey.indexOf(":", 6);
  if (agentIdEnd === -1) {
    return null;
  }
  const agentId = sessionKey.slice(6, agentIdEnd).trim();
  const rest = sessionKey.slice(agentIdEnd + 1);
  return agentId && rest && !rest.startsWith(":") ? { agentId, rest } : null;
}

export function normalizeMainKey(value: string | undefined | null): string {
  return normalizeLowercaseStringOrEmpty(value) || DEFAULT_MAIN_KEY;
}

export function buildAgentMainSessionKey(params: {
  agentId: string;
  mainKey?: string | undefined;
}): string {
  return `agent:${normalizeAgentId(params.agentId)}:${normalizeMainKey(params.mainKey)}`;
}
