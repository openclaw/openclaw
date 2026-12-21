import { resolveDaemonInstallBlockMessage } from "../cli/daemon-cli/shared.js";
import { resolveContainerHostServiceBlock } from "../daemon/container-host.js";
import { OPENCLAW_WRAPPER_ENV_KEY } from "../daemon/program-args.js";
import { isGatewayServiceInstalled } from "../daemon/service-load-state.js";
import { resolveGatewayService } from "../daemon/service.js";
import { isSystemdUserServiceAvailable } from "../daemon/systemd.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

export async function resolveOnboardingContainerBlock() {
  const signal = getAsyncWorkSignal();
  const block = await resolveContainerHostServiceBlock({
    service: "gateway",
    wrapperPath: process.env[OPENCLAW_WRAPPER_ENV_KEY],
  });
  signal?.throwIfAborted();
  if (!block) {
    return undefined;
  }
  const installed = await isGatewayServiceInstalled(resolveGatewayService(), { env: process.env });
  signal?.throwIfAborted();
  return installed ? undefined : block;
}

export async function canOfferGatewayServiceForOnboarding(): Promise<boolean> {
  if (resolveDaemonInstallBlockMessage("gateway") || resolveGatewayService().unsupportedReason) {
    return false;
  }
  return (
    process.platform !== "linux" ||
    ((await isSystemdUserServiceAvailable()) && !(await resolveOnboardingContainerBlock()))
  );
}
