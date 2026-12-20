export const enum CommandLane {
  Main = "main",
  SystemAgent = "system-agent",
  SystemAgentInference = "system-agent-inference",
  Cron = "cron",
  CronNested = "cron-nested",
  InternalEvent = "internal-event",
  HookDispatch = "hook-dispatch",
  Background = "background",
  RestartRecovery = "restart-recovery",
  Subagent = "subagent",
  ActiveMemory = "active-memory",
  Nested = "nested",
}

export const SUBAGENT_LANE_PREFIX = `${CommandLane.Subagent}:`;
export const SWARM_LANE_PREFIX = `${SUBAGENT_LANE_PREFIX}swarm:`;

export type CommandLaneConfiguration = {
  readonly lane: string;
  readonly maxConcurrent: number;
};

// Event starts contend with chat for the session writer. Limit local preparation
// separately so that calls already waiting on the model can overlap.
export const INTERNAL_EVENT_LANE: CommandLaneConfiguration & { readonly maxPreparing: number } = {
  lane: CommandLane.InternalEvent,
  maxConcurrent: 32,
  maxPreparing: 2,
};

export const STATIC_COMMAND_LANES = [
  CommandLane.Main,
  CommandLane.SystemAgent,
  CommandLane.SystemAgentInference,
  CommandLane.Cron,
  CommandLane.CronNested,
  CommandLane.InternalEvent,
  CommandLane.HookDispatch,
  CommandLane.Background,
  CommandLane.RestartRecovery,
  CommandLane.Subagent,
  CommandLane.ActiveMemory,
  CommandLane.Nested,
] as const;
