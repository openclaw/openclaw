type PluginCommandScheduleRequest = {
  requestId: string;
  command: string;
  args?: string;
  schedule: { kind: "at"; at: string } | { kind: "every"; everyMs: number };
  deadlineAtMs: number;
  maxRuns: number;
};

export type PluginCommandScheduledTurns = {
  schedule: (request: PluginCommandScheduleRequest) => Promise<{
    jobId: string;
    deadlineAtMs: number;
    maxRuns: number;
    survivesRestart: boolean;
  }>;
};
