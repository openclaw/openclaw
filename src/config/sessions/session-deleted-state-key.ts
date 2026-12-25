import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { INTERNAL_SESSION_EFFECTS_SEGMENT } from "./internal-session-key.js";

const DELETED_STATE_SEGMENT = `${INTERNAL_SESSION_EFFECTS_SEGMENT}:deleted-state`;
export const DELETED_SESSION_STATE_KEY_PATTERN = `agent:%:${DELETED_STATE_SEGMENT}:%`;

export function isDeletedSessionStateKey(sessionKey: string): boolean {
  return sessionKey.includes(`:${DELETED_STATE_SEGMENT}:`);
}

export function resolveDeletedSessionStateKey(agentId: string, sessionId: string): string {
  return `agent:${agentId}:${DELETED_STATE_SEGMENT}:${sha256Hex(sessionId).slice(0, 32)}`;
}
