export const enum CommandLane {
  Main = "main",
  Talk = "talk",
  SystemAgent = "system-agent",
  SystemAgentInference = "system-agent-inference",
  Cron = "cron",
  CronNested = "cron-nested",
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

export const STATIC_COMMAND_LANES = [
  CommandLane.Main,
  CommandLane.Talk,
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
