import path from "node:path";
import { resolveServiceEntrypointIndex } from "../../daemon/service-layout.js";
import { hasGatewayServiceLauncherOverride } from "../../daemon/service-types.js";
import type { GatewayService } from "../../daemon/service.js";
import { isImplicitLocalGatewayTarget } from "../../gateway/call.js";
import { ignoreNonCleanupCommandError } from "../../process/exec-result.js";
import { tryAdoptInstalledPackageForGateway } from "../../update/cli.js";
import { resolvePrefix } from "../../update/store.js";
import { assertGatewayServiceActionAllowed } from "./shared.js";

export async function tryAdoptManagedGatewayPackage(
  service: GatewayService,
  action: "start" | "restart",
  json: boolean,
) {
  const command = await service
    .readCommand(process.env, { requireEffective: true })
    .catch(ignoreNonCleanupCommandError);
  if (!command || hasGatewayServiceLauncherOverride(command)) {
    return undefined;
  }
  const entry = resolveServiceEntrypointIndex(command.programArguments);
  if (
    entry === undefined ||
    !path.isAbsolute(command.programArguments[entry]!) ||
    path.resolve(command.programArguments[entry]!) !==
      path.join(resolvePrefix(), "openclaw-launcher.mjs") ||
    !(await isImplicitLocalGatewayTarget({}))
  ) {
    return undefined;
  }
  assertGatewayServiceActionAllowed(action, `${action} the gateway`);
  return await tryAdoptInstalledPackageForGateway({ json, action });
}
