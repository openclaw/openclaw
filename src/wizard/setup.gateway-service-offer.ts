import { resolveDaemonInstallBlockMessage } from "../cli/daemon-cli/shared.js";
import { resolveContainerHostServiceBlock } from "../daemon/container-host.js";
import { OPENCLAW_WRAPPER_ENV_KEY } from "../daemon/program-args.js";
import { resolveGatewayService } from "../daemon/service.js";
import { isSystemdUserServiceAvailable } from "../daemon/systemd.js";

export async function canOfferGatewayServiceForOnboarding(): Promise<boolean> {
  if (
    resolveDaemonInstallBlockMessage("gateway") ||
    (await resolveContainerHostServiceBlock({
      service: "gateway",
      wrapperPath: process.env[OPENCLAW_WRAPPER_ENV_KEY],
    })) ||
    resolveGatewayService().unsupportedReason
  ) {
    return false;
  }
  return process.platform !== "linux" || (await isSystemdUserServiceAvailable());
}
