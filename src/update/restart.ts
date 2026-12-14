import { scheduleGatewayRestart } from "../infra/restart.js";
import { readTrial } from "./store.js";

export function schedulePreparedUpdateRestart(
  options: Parameters<typeof scheduleGatewayRestart>[0],
) {
  return scheduleGatewayRestart({ ...options, deferAutonomousWork: true });
}

export async function prepareUpdateRestartAdmission(reason?: string): Promise<boolean> {
  if (reason !== "update.run") {
    return false;
  }
  try {
    return (await readTrial())?.phase === "pending";
  } catch (cause) {
    throw new Error(
      "Cannot verify prepared update activation. Run openclaw update status before retrying the update.",
      { cause },
    );
  }
}
