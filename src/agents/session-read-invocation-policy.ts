import { KNOWLEDGE_CONVERSATION_SCRIBE } from "./knowledge-scribe-scope.js";

export function resolveSessionReadInvocationPolicy(options?: {
  agentSessionKey?: string;
  runSessionKey?: string;
  runId?: string;
  sessionReadScopeKey?: string;
  scheduledToolTargets?: { sessionReadAgentOnly?: boolean };
  toolBindings?: Readonly<Record<string, unknown>>;
}) {
  const requesterSessionKey = options?.runSessionKey?.trim() || options?.agentSessionKey;
  return {
    sessionReadScopeKey: options?.sessionReadScopeKey,
    sessionReadAgentOnly:
      options?.scheduledToolTargets?.sessionReadAgentOnly === true ||
      options?.toolBindings?.knowledge_scribe === "conversations" ||
      Boolean(
        requesterSessionKey &&
        options?.runId?.startsWith(KNOWLEDGE_CONVERSATION_SCRIBE + ":" + requesterSessionKey + ":"),
      ),
  };
}
