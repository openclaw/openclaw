export const harnessSessionKey = (agentId: string, harnessId: string, sessionId: string) =>
  `agent:${agentId}:harness:${harnessId}:${sessionId}`;
