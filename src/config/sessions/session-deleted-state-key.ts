import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expressionBuilder, type Expression } from "kysely";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { INTERNAL_SESSION_EFFECTS_SEGMENT } from "./internal-session-key.js";

const DELETED_STATE_SEGMENT = `${INTERNAL_SESSION_EFFECTS_SEGMENT}:deleted-state`;
const SESSION_ID_DIGEST_LENGTH = 32;

export function matchesDeletedSessionStateKey(sessionKey: Expression<string>) {
  const eb = expressionBuilder<DB, "session_windows">();
  return eb.and([
    eb(
      sessionKey,
      "like",
      `agent:%:${DELETED_STATE_SEGMENT}:${"_".repeat(SESSION_ID_DIGEST_LENGTH)}`,
    ),
    eb(sessionKey, "not like", `agent:%:%:${DELETED_STATE_SEGMENT}:%`),
  ]);
}

export function isDeletedSessionStateKey(sessionKey: string, sessionId: string): boolean {
  const agentId = sessionKey.split(":", 2)[1];
  return agentId !== undefined && sessionKey === resolveDeletedSessionStateKey(agentId, sessionId);
}

export function resolveDeletedSessionStateKey(agentId: string, sessionId: string): string {
  return `agent:${agentId}:${DELETED_STATE_SEGMENT}:${sha256Hex(sessionId).slice(0, SESSION_ID_DIGEST_LENGTH)}`;
}
