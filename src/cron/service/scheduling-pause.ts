import { isGatewayAutonomousWorkHeld } from "../../process/gateway-work-admission.js";
import type { CronServiceState } from "./state.js";

export function isCronSchedulingPaused(state: CronServiceState): boolean {
  return state.schedulingPaused || isGatewayAutonomousWorkHeld();
}
