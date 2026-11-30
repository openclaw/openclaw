import { OPENCLAW_WRAPPER_ENV_KEY } from "../../daemon/program-args.js";
import {
  getGatewayServiceUpdateNativeCommand,
  isUpdateOwnedGatewayServiceCommand,
} from "../../daemon/service-update-authority.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import type { DaemonInstallOptions } from "./types.js";

export function resolveLaunchAgentReplacementBlock(opts: DaemonInstallOptions, digest: string) {
  if (process.platform !== "darwin" || !/^[0-9a-f]{64}$/.test(digest)) {
    return "Replacing a stopped LaunchAgent requires macOS and a captured definition digest.";
  }
  if (
    opts.restoreServiceCli !== undefined ||
    opts.wrapper !== undefined ||
    isUpdateOwnedGatewayServiceCommand() ||
    getGatewayServiceUpdateNativeCommand() ||
    isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS)
  ) {
    return "Replacing a stopped LaunchAgent requires a direct install without recovery or a wrapper.";
  }
  return undefined;
}

export async function checkCapturedLaunchAgentBeforeInstall(
  installEnv: NodeJS.ProcessEnv,
  digest: string,
  loaded: boolean,
) {
  if (loaded || installEnv[OPENCLAW_WRAPPER_ENV_KEY]?.trim()) {
    return "The selected LaunchAgent is loaded or uses a launcher override; refusing replacement.";
  }
  try {
    const launchd = await import("../../daemon/launchd-replacement.js");
    const captured = await launchd.readCapturedLaunchAgentReplacement(installEnv, digest);
    await captured.assertAbsentAndCurrent();
  } catch (error) {
    return `Gateway install blocked: ${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}
