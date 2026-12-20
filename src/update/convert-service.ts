import path from "node:path";
import { isNamedProfile } from "../config/paths.js";
import {
  readDaemonRuntimePinForInstall,
  withDaemonRuntimePinMigration,
} from "../daemon/runtime-pin-state.js";
import { resolveTaskName } from "../daemon/schtasks-layout.js";
import { probeScheduledTaskExists } from "../daemon/schtasks-state-probe.js";
import { findSystemdServiceAccountMismatch } from "../daemon/service-inspection-error.js";
import {
  gatewayServiceCommandHasSeparateInaccessibleRoot,
  gatewayServiceCommandMatchesRoot,
  gatewayServiceCommandUsesTree,
  isInaccessibleServiceProbeError,
  resolveServiceEntrypointIndex,
} from "../daemon/service-layout.js";
import { reconcileGatewayServiceDefinition } from "../daemon/service-reconciliation.js";
import { resolveManagedGatewayServiceCommand } from "../daemon/service-types.js";
import { resolveGatewayService } from "../daemon/service.js";
import { createNullWriter } from "../shared/null-writer.js";
import { activeManagedNodePatch } from "./managed-node.js";

export const isSystemServiceSource = (source = "") =>
  /^\/(?:Library\/LaunchDaemons|etc\/systemd|usr\/lib\/systemd|lib\/systemd)\//.test(source);

export async function stageReleaseService(params: {
  runningRoot: string;
  launcher: string;
  runtime?: string;
  preferPatchedNode?: boolean;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
}): Promise<void> {
  const service = resolveGatewayService();
  if ((await service.hasInstalledDefinition?.({ env: params.env })) === false) {
    return;
  }
  const command = await service
    .readCommand(params.env, { requireEffective: true })
    .catch(async (error: unknown) => {
      const unit = findSystemdServiceAccountMismatch(error);
      const hostUnit =
        unit &&
        (await service
          .readCommand(params.env, {
            systemdReadTarget: { ...unit, scope: "system" },
            requireEffective: true,
            requireHostLauncher: true,
          })
          .then(() => undefined, findSystemdServiceAccountMismatch));
      if (hostUnit && hostUnit.unitPath === unit?.unitPath && hostUnit.unitName === unit.unitName) {
        let match: boolean | null = null;
        try {
          match = (await gatewayServiceCommandUsesTree(params.runningRoot, hostUnit))
            ? true
            : await gatewayServiceCommandMatchesRoot(params.runningRoot, hostUnit);
        } catch (err) {
          if (!isInaccessibleServiceProbeError(err)) {
            throw err;
          }
        }
        if (
          match === false ||
          (match === null &&
            (await gatewayServiceCommandHasSeparateInaccessibleRoot(params.runningRoot, hostUnit)))
        ) {
          return null;
        }
      }
      throw error;
    });
  if (!command || (await gatewayServiceCommandMatchesRoot(params.runningRoot, command)) !== true) {
    return;
  }
  if (
    (process.platform === "win32" &&
      probeScheduledTaskExists(resolveTaskName(params.env)) === false) ||
    isSystemServiceSource(command.sourcePath)
  ) {
    return;
  }
  const seal = await service.readDefinitionMutationCapability?.({ env: params.env });
  if (seal?.kind === "sealed" && !isNamedProfile(params.env)) {
    return params.warn("Sealed service definition left unchanged; it starts the new release.");
  }
  const managed = resolveManagedGatewayServiceCommand(command)!;
  const entry = resolveServiceEntrypointIndex(managed.programArguments);
  if (entry === undefined) {
    throw new Error("The managed Gateway entrypoint could not be inspected.");
  }
  if (path.resolve(managed.programArguments[entry]!) === params.launcher) {
    return;
  }
  const pin = await withDaemonRuntimePinMigration(params.env, () =>
    readDaemonRuntimePinForInstall({ kind: "gateway", env: params.env }, command, false),
  );
  const programArguments = [...managed.programArguments];
  programArguments[entry] = params.launcher;
  const runtime = params.runtime && entry > 0 ? params.runtime : undefined;
  if (runtime) {
    programArguments[0] = runtime;
  } else if (params.preferPatchedNode && !pin.pin && entry > 0) {
    const previous = programArguments[0]!;
    programArguments[0] = (await activeManagedNodePatch(previous, params.env)) ?? previous;
  }
  const expectedCommand = { ...managed, programArguments };
  await reconcileGatewayServiceDefinition({
    env: params.env,
    root: params.runningRoot,
    command,
    expectedCommand,
    warn: params.warn,
    keepOperatorEdits: process.platform === "linux",
    install: (definitionTransaction) =>
      service.stage({
        ...expectedCommand,
        env: params.env,
        stdout: createNullWriter(),
        preserveAutoStart: true,
        runtimePinUpdate: {
          expected: pin,
          pin: runtime ? { runtime: "bun", path: runtime } : pin.pin,
          requireDefinitionMatch: true,
        },
        definitionTransaction,
        warn: params.warn,
      }),
  });
}
