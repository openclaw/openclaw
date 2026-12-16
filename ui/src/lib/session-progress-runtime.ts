/** Live session facts, separate from the agent-authored durable plan. */
export type SessionProgressCardRuntime = {
  known?: boolean;
  connected?: boolean;
  hasActiveSubagentRun?: boolean;
  lastRunError?: string;
  childError?: string;
  waitingOn?: string;
  /** Exact counts only after the session's own child roster has loaded. */
  children?: {
    running: number;
    queued: number;
    waiting: number;
    failed: number;
    stopped?: number;
  };
};
