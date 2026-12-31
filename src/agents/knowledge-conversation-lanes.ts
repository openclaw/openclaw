import { getCommandLaneSnapshot } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";

export function conversationReadConcurrency() {
  const main = getCommandLaneSnapshot();
  const cron = getCommandLaneSnapshot(CommandLane.CronNested);
  return main.activeCount || main.queuedCount || cron.queuedCount || cron.activeCount > 1 ? 1 : 2;
}
