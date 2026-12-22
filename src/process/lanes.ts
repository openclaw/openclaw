/** Named queue lanes for work that must not interleave with the main command stream. */
export const enum CommandLane {
  Main = "main",
  SystemAgent = "system-agent",
  SystemAgentInference = "system-agent-inference",
  Cron = "cron",
  CronNested = "cron-nested",
  /**
   * External hook agent-run dispatch. Distinct from `cron-nested` so hook work
   * is schedulable in its own right; capacity is bounded by the shared lane
   * group rather than by adding a slot outside the cron budget.
   */
  HookDispatch = "hook-dispatch",
  Background = "background",
  RestartRecovery = "restart-recovery",
  Subagent = "subagent",
  ActiveMemory = "active-memory",
  Nested = "nested",
}

export const SUBAGENT_LANE_PREFIX = `${CommandLane.Subagent}:`;
export const SWARM_LANE_PREFIX = `${SUBAGENT_LANE_PREFIX}swarm:`;

export type ReplyRunLane = CommandLane.Main | CommandLane.CronNested | CommandLane.RestartRecovery;

export type CommandLaneConfiguration = {
  readonly lane: string;
  readonly maxConcurrent: number;
};

// Keep the exported diagnostics inventory closed so per-session lanes cannot
// turn a saturation snapshot into an unbounded payload.
export const STATIC_COMMAND_LANES = [
  CommandLane.Main,
  CommandLane.SystemAgent,
  CommandLane.SystemAgentInference,
  CommandLane.Cron,
  CommandLane.CronNested,
  CommandLane.HookDispatch,
  CommandLane.Background,
  CommandLane.RestartRecovery,
  CommandLane.Subagent,
  CommandLane.ActiveMemory,
  CommandLane.Nested,
] as const;
