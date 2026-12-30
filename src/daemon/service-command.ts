import type { GatewayService, GatewayServiceEnv } from "./service-types.js";

export async function readGatewayServiceCommandLocation(env: GatewayServiceEnv) {
  if (process.platform === "linux") {
    const { readSystemdServiceCommandLocation } = await import("./systemd-service-files.js");
    const location = await readSystemdServiceCommandLocation(env, undefined, undefined, false);
    return location.kind === "command" ? location.command : null;
  }
  if (process.platform === "darwin") {
    const { readLoadedLaunchAgentCommandLocation } = await import("./launchd-runtime.js");
    const loaded = await readLoadedLaunchAgentCommandLocation(env);
    if (loaded) {
      return loaded;
    }
  }
  return readGatewayServiceCommand(env, {
    requireLoaded: process.platform === "win32",
    allowMissingDefinition: true,
  });
}

export const readGatewayServiceCommand: GatewayService["readCommand"] = async (env, options) => {
  const serviceEnv = { ...env };
  const readOptions = options && {
    ...options,
    systemdReadTarget: options.systemdReadTarget && { ...options.systemdReadTarget },
  };
  switch (process.platform) {
    case "darwin":
      return (await import("./launchd-runtime.js")).readLaunchAgentProgramArguments(
        serviceEnv,
        readOptions,
      );
    case "linux":
      return (await import("./systemd-service-files.js")).readSystemdServiceExecStart(
        serviceEnv,
        readOptions,
      );
    case "win32":
      return (await import("./schtasks-layout.js")).readScheduledTaskCommand(
        serviceEnv,
        readOptions,
      );
    default:
      return null;
  }
};
