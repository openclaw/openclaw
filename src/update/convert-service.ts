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
  gatewayServiceCommandMatchesRoot,
  gatewayServiceCommandUsesTree,
  resolveServiceEntrypointIndex,
} from "../daemon/service-layout.js";
import { reconcileGatewayServiceDefinition } from "../daemon/service-reconciliation.js";
import {
  assertServiceDefinitionWritable,
  resolveManagedGatewayServiceCommand,
  type GatewayServiceCommandConfig,
} from "../daemon/service-types.js";
import { resolveGatewayService } from "../daemon/service.js";
import { createNullWriter } from "../shared/null-writer.js";
import { activeManagedNodePatch } from "./managed-node.js";

async function inspectReleaseService(params: { runningRoot: string; env: NodeJS.ProcessEnv }) {
  const service = resolveGatewayService();
  if ((await service.hasInstalledDefinition?.({ env: params.env })) === false) {
    return undefined;
  }
  const command = await service
    .readCommand(params.env, { requireEffective: true })
    .catch(async (error: unknown) => {
      const unit = findSystemdServiceAccountMismatch(error);
      if (
        unit &&
        (await service
          .readCommand(params.env, {
            systemdReadTarget: { ...unit, scope: "system" },
            requireEffective: true,
            requireHostLauncher: true,
          })
          .then(() => false, findSystemdServiceAccountMismatch)) &&
        !(await gatewayServiceCommandUsesTree(params.runningRoot, unit)) &&
        (await gatewayServiceCommandMatchesRoot(params.runningRoot, unit)) === false
      ) {
        return null;
      }
      throw error;
    });
  if (!command || (await gatewayServiceCommandMatchesRoot(params.runningRoot, command)) !== true) {
    return undefined;
  }
  const source = command.sourcePath?.replaceAll("\\", "/");
  if (
    (process.platform === "win32" &&
      probeScheduledTaskExists(resolveTaskName(params.env)) === false) ||
    source?.startsWith("/Library/LaunchDaemons/") ||
    source?.startsWith("/etc/systemd/") ||
    source?.startsWith("/usr/lib/systemd/") ||
    source?.startsWith("/lib/systemd/")
  ) {
    return undefined;
  }
  const seal = await service.readDefinitionMutationCapability?.({ env: params.env });
  return { service, command, seal };
}

function resolveReleaseServiceEntry(command: GatewayServiceCommandConfig) {
  const managed = resolveManagedGatewayServiceCommand(command)!;
  const entry = resolveServiceEntrypointIndex(managed.programArguments);
  if (entry === undefined) {
    throw new Error("The managed Gateway entrypoint could not be inspected.");
  }
  return { managed, entry };
}

export async function assertReleaseServiceDefinitionWritable(params: {
  runningRoot: string;
  launcher: string;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  const inspected = await inspectReleaseService(params);
  if (!inspected?.seal || (inspected.seal.kind === "sealed" && !isNamedProfile(params.env))) {
    return;
  }
  const { managed, entry } = resolveReleaseServiceEntry(inspected.command);
  if (path.resolve(managed.programArguments[entry]!) !== params.launcher) {
    assertServiceDefinitionWritable(inspected.seal);
  }
}

export async function stageReleaseService(params: {
  runningRoot: string;
  launcher: string;
  runtime?: string;
  preferPatchedNode?: boolean;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
}): Promise<void> {
  const inspected = await inspectReleaseService(params);
  if (!inspected) {
    return;
  }
  const { service, command, seal } = inspected;
  if (seal?.kind === "sealed" && !isNamedProfile(params.env)) {
    return params.warn("Sealed service definition left unchanged; it starts the new release.");
  }
  const { managed, entry } = resolveReleaseServiceEntry(command);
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
