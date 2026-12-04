import fs from "node:fs/promises";
import { readConfigFileSnapshot } from "../../config/config.js";
import { resolveGatewayInstallEntrypoint } from "../../daemon/gateway-entrypoint.js";
import { resolveServiceEntrypoint } from "../../daemon/service-layout.js";
import type { GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import { sameFsObject } from "../../infra/path-case.js";
import type { FinishUpdateParams } from "./update-command-finish-types.js";
import { prepareUpdateRestart } from "./update-command-restart-context.js";
import { withUpdateStateRead } from "./update-command-result.js";
import type { PreManagedServiceStop } from "./update-command-service-context-types.js";
import { withOwnedManagedUpdateEnv } from "./update-command-service-env.js";

async function sameInstalledFile(left: string | undefined, right: string | undefined) {
  if (!left || !right) {
    return false;
  }
  const stat = (file: string) => fs.stat(file, { bigint: true }).catch(ignoreMissingPath);
  const [a, b] = await Promise.all([stat(left), stat(right)]);
  return Boolean(a?.isFile() && b?.isFile() && a.ino !== 0n && sameFsObject(a, b));
}

export async function canLeaveStopped(
  startup: GatewayServiceCommandConfig,
  params: FinishUpdateParams,
  postUpdateRoot: string,
  currentServiceStop: () => PreManagedServiceStop | undefined,
) {
  return (
    // CLI admission also sets the run ID; only a managed handoff has a handoff ID.
    !params.controlPlaneUpdateSentinelMeta?.handoffId &&
    process.env.OPENCLAW_UPDATE_RUN_HANDOFF !== "1" &&
    !currentServiceStop()?.windowsTaskAutoStartRecovery &&
    (await sameInstalledFile(
      startup.programArguments[0],
      params.packageUpdateNodeRunner ?? process.execPath,
    )) &&
    (await sameInstalledFile(
      resolveServiceEntrypoint(startup),
      await resolveGatewayInstallEntrypoint(postUpdateRoot),
    ))
  );
}

export function readRestartConfig(params: FinishUpdateParams) {
  return withOwnedManagedUpdateEnv(params.ownedManagedUpdateEnv, async () =>
    withUpdateStateRead(
      () =>
        readConfigFileSnapshot({
          observe: false,
          skipPluginValidation: true,
          suppressFutureVersionWarning: true,
        }),
      params.opts.run?.deadline?.remainingMs() ?? params.updateStepTimeoutMs,
    ),
  );
}

export function readRestartContext(
  params: Parameters<typeof prepareUpdateRestart>[0] & Pick<FinishUpdateParams, "opts">,
  snapshot: Parameters<typeof prepareUpdateRestart>[1],
) {
  return withUpdateStateRead(
    () => prepareUpdateRestart(params, snapshot),
    params.opts.run?.deadline?.remainingMs() ?? params.updateStepTimeoutMs,
  );
}
