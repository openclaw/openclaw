export function mainSessionTarget(sessionId: string, sessionKey: string, storePath: string) {
  return { agentId: "main", sessionId, sessionKey, storePath };
}
