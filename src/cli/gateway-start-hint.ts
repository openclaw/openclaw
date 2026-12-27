import type { OpenClawConfig } from "../config/types.js";
import { defaultGatewayBindMode } from "../gateway/net.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { formatCliCommand } from "./command-format.js";

export function gatewayStartupBind(cfg: OpenClawConfig, serviceArgs?: readonly string[]) {
  // A launch override makes config-only bind evidence insufficient for startup advice.
  if (serviceArgs?.some((arg) => /^--(?:bind|tailscale)(?:=|$)/u.test(arg))) {
    return undefined;
  }
  return cfg.gateway?.bind ?? defaultGatewayBindMode(cfg.gateway?.tailscale?.mode);
}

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
