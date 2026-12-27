import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../packages/gateway-protocol/src/startup-unavailable.js";
import { resolveUiRequestTimeoutMs } from "../lib/ui-timeouts.ts";

export function startupAdmissionTimeouts() {
  return resolveUiRequestTimeoutMs(
    "ui.gateway.startup-admission",
    GATEWAY_STARTUP_ADMISSION_WAIT_MS,
  );
}
