import { resolveDaemonInstallBlockMessage } from "../cli/daemon-cli/shared.js";
import {
  type ContainerHostServiceBlock,
  resolveContainerHostServiceBlock,
} from "../daemon/container-host.js";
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
    isInstalled: () => isGatewayServiceInstalled(resolveGatewayService(), { env: process.env }),
  });
  signal?.throwIfAborted();
  return block;
}

export type GatewayServiceOnboardingOffer =
  | { offer: true }
  | { offer: false; containerBlock?: ContainerHostServiceBlock };

export async function resolveGatewayServiceOfferForOnboarding(): Promise<GatewayServiceOnboardingOffer> {
  if (resolveDaemonInstallBlockMessage("gateway") || resolveGatewayService().unsupportedReason) {
    return { offer: false };
  }
  if (process.platform !== "linux") {
    return { offer: true };
  }
  if (!(await isSystemdUserServiceAvailable())) {
    return { offer: false };
  }
  const containerBlock = await resolveOnboardingContainerBlock();
  return containerBlock ? { offer: false, containerBlock } : { offer: true };
}
