export type AgentRunSessionTarget = {
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  storePath?: string;
  threadId?: string | number;
  expectedLifecycleRevision?: string;
  expectedWriterRunId?: string;
};

export type BoundAgentRunSessionTarget = Required<
  Pick<AgentRunSessionTarget, "agentId" | "sessionId" | "sessionKey" | "storePath">
> &
  Pick<AgentRunSessionTarget, "expectedLifecycleRevision" | "expectedWriterRunId">;
