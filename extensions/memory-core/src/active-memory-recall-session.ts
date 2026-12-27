const RECALL_SESSION_ID = /^active-memory-[a-z0-9]+-[a-f0-9]{8}$/i;
const RECALL_SESSION_KEY = /:active-memory:[a-f0-9]{12}$/i;

export function isActiveMemoryRecallSessionKey(sessionKey: string | undefined): boolean {
  return Boolean(sessionKey && RECALL_SESSION_KEY.test(sessionKey.trim()));
}

export function isActiveMemoryRecallSession(params: {
  sessionId?: string;
  sessionKey?: string;
  pluginOwnerId?: string;
}): boolean {
  return (
    params.pluginOwnerId === "active-memory" ||
    isActiveMemoryRecallSessionKey(params.sessionKey) ||
    Boolean(params.sessionId && RECALL_SESSION_ID.test(params.sessionId))
  );
}
