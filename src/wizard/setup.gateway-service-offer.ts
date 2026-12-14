import { resolveDaemonInstallBlockMessage } from "../cli/daemon-cli/shared.js";
import { resolveGatewayService } from "../daemon/service.js";
import { isSystemdUserServiceAvailable } from "../daemon/systemd.js";

export async function canOfferGatewayServiceForOnboarding(): Promise<boolean> {
  if (resolveDaemonInstallBlockMessage("gateway") || resolveGatewayService().unsupportedReason) {
    return false;
  }
  return process.platform !== "linux" || (await isSystemdUserServiceAvailable());
}
