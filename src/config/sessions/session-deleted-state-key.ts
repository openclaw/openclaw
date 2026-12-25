import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { INTERNAL_SESSION_EFFECTS_SEGMENT } from "./internal-session-key.js";

const DELETED_STATE_SEGMENT = `${INTERNAL_SESSION_EFFECTS_SEGMENT}:deleted-state`;
const SESSION_ID_DIGEST_LENGTH = 32;
export const DELETED_SESSION_STATE_KEY_PATTERN = `agent:%:${DELETED_STATE_SEGMENT}:${"_".repeat(SESSION_ID_DIGEST_LENGTH)}`;

export function isDeletedSessionStateKey(sessionKey: string, sessionId: string): boolean {
  const agentId = sessionKey.split(":", 2)[1];
  return agentId !== undefined && sessionKey === resolveDeletedSessionStateKey(agentId, sessionId);
}

export function resolveDeletedSessionStateKey(agentId: string, sessionId: string): string {
  return `agent:${agentId}:${DELETED_STATE_SEGMENT}:${sha256Hex(sessionId).slice(0, SESSION_ID_DIGEST_LENGTH)}`;
}
