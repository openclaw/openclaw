import type { OpenClawConfig } from "../../config/types.openclaw.js";

export function hasManagedComputerOverride(config: OpenClawConfig) {
  const host = config.desktop?.host;
  return host?.enabled === true && host.managed === true && host.port === undefined;
}

export function resolveGatewayComputerTarget(config: OpenClawConfig) {
  const computer = config.desktop?.computer;
  if (computer === "off") {
    return "off";
  }
  if (hasManagedComputerOverride(config)) {
    return "managed";
  }
  return computer ? (`interactive:${computer}` as const) : "native";
}
