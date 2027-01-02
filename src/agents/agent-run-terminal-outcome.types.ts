import type { AgentRunTerminalFacts } from "@openclaw/normalization-core/agent-run-terminal-outcome";

export type AgentRunTerminalOutcome = AgentRunTerminalFacts & {
  activeSteer?: {
    runId: string;
    status: "accepted" | "rejected" | "indeterminate";
    reason?: string;
  };
  error?: string;
  startedAt?: number;
  endedAt?: number;
};
