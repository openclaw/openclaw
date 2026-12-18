import { parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import type { IngestOrigin } from "./store.js";

/** Only project routing fields; host contexts can also contain sensitive runtime data. */
export function ingestOrigin(
  caller?: { agentId?: string; sessionKey?: string },
  cardId?: string,
): IngestOrigin {
  const sessionKey = caller?.sessionKey?.trim();
  const sessionAgent = sessionKey && parseAgentSessionKey(sessionKey)?.agentId;
  const agentId = caller?.agentId?.trim() || sessionAgent;
  return {
    ...(agentId ? { agentId } : {}),
    ...(sessionKey && sessionAgent === agentId && agentId ? { sessionKey } : {}),
    ...(cardId ? { cardId } : {}),
  };
}
