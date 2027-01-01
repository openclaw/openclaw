import {
  CommandLane,
  SUBAGENT_LANE_PREFIX,
  type CommandLaneConfiguration,
} from "../../process/lanes.js";

export function resolveGlobalLane(
  lane?: string,
  context?: {
    spawnedBy?: string | null;
    sessionKey?: string;
    sessionId: string;
    swarmExecutionLane?: CommandLaneConfiguration;
  },
) {
  const cleaned = lane?.trim();
  if (cleaned === CommandLane.Cron) {
    return CommandLane.CronNested;
  }
  if (cleaned === "voice") {
    return CommandLane.Talk;
  }
  if (cleaned === CommandLane.Subagent) {
    if (context?.swarmExecutionLane) {
      return context.swarmExecutionLane.lane;
    }
    const owner =
      context?.spawnedBy?.trim() || context?.sessionKey?.trim() || context?.sessionId.trim();
    if (!owner) {
      throw new Error("Subagent command lane requires a parent or current session identity.");
    }
    return `${SUBAGENT_LANE_PREFIX}${owner}`;
  }
  return cleaned ? cleaned : CommandLane.Main;
}
