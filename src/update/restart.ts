import { scheduleGatewayRestart } from "../infra/restart.js";
import { readTrial } from "./store.js";

export function schedulePreparedUpdateRestart(
  options: Parameters<typeof scheduleGatewayRestart>[0],
) {
  return scheduleGatewayRestart({ ...options, deferAutonomousWork: true });
}

export async function hasPendingUpdateActivation(): Promise<boolean> {
  return (await readTrial())?.phase === "pending";
}
