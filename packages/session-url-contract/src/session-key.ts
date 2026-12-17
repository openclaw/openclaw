import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";

export const DEFAULT_MAIN_KEY = "main";

const INCOGNITO_SESSION_RE =
  /^\s*agent:[^:]+:(?:dashboard|subagent|internal-session-effects):incognito-[^:]*[^\s:]\s*$/i;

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

function hasSessionKeyPrefix(sessionKey: string | undefined | null, prefix: string): boolean {
  const raw = normalizeLowercaseStringOrEmpty(sessionKey);
  return (
    raw.startsWith(prefix) ||
    normalizeLowercaseStringOrEmpty(parseAgentSessionKeyParts(raw)?.rest).startsWith(prefix)
  );
}

export function isSubagentSessionKey(sessionKey: string | undefined | null): boolean {
  return hasSessionKeyPrefix(sessionKey, "subagent:");
}

/** Dashboard chats are conversations in their own right, even when spawned by another chat. */
export function isDashboardSessionKey(sessionKey: string | undefined | null): boolean {
  return hasSessionKeyPrefix(sessionKey, "dashboard:");
}

export function isAcpSessionKey(sessionKey: string | undefined | null): boolean {
  return hasSessionKeyPrefix(sessionKey, "acp:");
}

export type PinnableSessionMetadata = {
  spawnedBy?: string | null;
  parentSessionKey?: string | null;
  sidebarRoot?: boolean;
};

// Pins are sidebar-root facts; promotion does not change execution lineage.
// Durable dashboard sessions auto-parent to the agent main root for flow-up
// notices and sidebar threads; that lineage does not make them nested children.
export function isPinnableSession(
  sessionKey: string,
  entry: PinnableSessionMetadata | undefined,
  parsed: ParsedAgentSessionKey | null = parseAgentSessionKeyParts(
    normalizeLowercaseStringOrEmpty(sessionKey),
  ),
): boolean {
  if (normalizeLowercaseStringOrEmpty(parsed?.rest ?? sessionKey).startsWith("subagent:")) {
    return false;
  }
  if (entry?.sidebarRoot === true) {
    return true;
  }
  if (normalizeOptionalString(entry?.spawnedBy)) {
    return false;
  }
  const parentSessionKey = normalizeOptionalString(entry?.parentSessionKey);
  if (!parentSessionKey) {
    return true;
  }
  return (
    Boolean(parsed?.agentId) &&
    parentSessionKey === buildAgentMainSessionKey({ agentId: parsed!.agentId })
  );
}
