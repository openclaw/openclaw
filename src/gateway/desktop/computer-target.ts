import type { OpenClawConfig } from "../../config/types.openclaw.js";

export function resolveGatewayComputerTarget(config: OpenClawConfig) {
  const { host, computer } = config.desktop ?? {};
  if (host?.enabled && host.managed && host.port === undefined) {
    return "managed";
  }
  return !computer ? "native" : computer === "off" ? "off" : (`interactive:${computer}` as const);
}
