import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { formatCliCommand } from "./command-format.js";

export function formatLocalGatewayStartHint(port?: number, stoppedService = false): string {
  if (isGatewayExternallySupervised()) {
    return formatExternalSupervisorActionRequired("start the Gateway");
  }
  const command = stoppedService
    ? "openclaw gateway start"
    : port === undefined
      ? "openclaw gateway run"
      : `openclaw gateway run --port ${port}`;
  return "Start it with `" + formatCliCommand(command) + "`.";
}
