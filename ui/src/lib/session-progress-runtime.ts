export type SessionProgressCardRuntime = {
  known?: boolean;
  connected?: boolean;
  hasActiveSubagentRun?: boolean;
  backgroundProcessCount?: number;
  waitingForBackgroundProcess?: boolean;
  lastRunError?: string;
  childError?: string;
  waitingOn?: string;
  children?: {
    running: number;
    queued: number;
    waiting: number;
    failed: number;
    stopped?: number;
  };
};
