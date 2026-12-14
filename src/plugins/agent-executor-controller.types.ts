export type AgentExecutorBinding = {
  sessionKey: string;
  agentId: string;
  nativeSessionId: string;
  environmentId: string;
  remoteUrl: string;
  workspaceDirectory: string;
};

export type AgentExecutorContext = {
  signal: AbortSignal;
  assertCurrent: () => void;
};

export type AgentExecutorController = {
  workspaceDirectory: string;
  ensure: (binding: AgentExecutorBinding, context: AgentExecutorContext) => Promise<void>;
  retire: (binding: AgentExecutorBinding, context: AgentExecutorContext) => Promise<void>;
};
