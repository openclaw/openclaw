import type { OpenClawConfig } from "../../config/types.openclaw.js";

export async function desktopSetupSupported() {
  if (process.platform !== "linux") {
    return false;
  }
  const { supportsGatewayDesktop } = await import("./native-computer-launch.js");
  return supportsGatewayDesktop();
}

export async function desktopAccessMode(config: OpenClawConfig, path?: string) {
  if (await desktopSetupSupported()) {
    return "setup";
  }
  if (config.desktop?.computer && config.desktop.computer !== "off") {
    return "off";
  }
  const { hasStoredComputerConsent } = await import("./computer-consent.js");
  return (await hasStoredComputerConsent(
    path ?? (await import("../../config/paths.js")).resolveConfigPath(),
  ).catch(() => false))
    ? "off"
    : undefined;
}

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
