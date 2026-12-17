import path from "node:path";
import {
  readDaemonRuntimePinForInstall,
  withDaemonRuntimePinMigration,
} from "../daemon/runtime-pin-state.js";
import { resolveTaskName } from "../daemon/schtasks-layout.js";
import { probeScheduledTaskExists } from "../daemon/schtasks-state-probe.js";
import {
  findSystemdServiceAccountMismatch,
  type SystemdServiceAccountMismatch,
} from "../daemon/service-inspection-error.js";
import {
  gatewayServiceCommandMatchesRoot,
  gatewayServiceCommandOverlapsRawTree,
  resolveServiceEntrypointIndex,
} from "../daemon/service-layout.js";
import { reconcileGatewayServiceDefinition } from "../daemon/service-reconciliation.js";
import type { GatewayService, GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { resolveManagedGatewayServiceCommand } from "../daemon/service-types.js";
import { resolveGatewayService } from "../daemon/service.js";
import { createNullWriter } from "../shared/null-writer.js";

export async function stageReleaseService(params: {
  runningRoot: string;
  launcher: string;
  runtime?: string;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
}): Promise<void> {
  const service = resolveGatewayService();
  if ((await service.hasInstalledDefinition?.({ env: params.env })) === false) {
    return;
  }
  let command: GatewayServiceCommandConfig | null;
  try {
    command = await service.readCommand(params.env, { requireEffective: true });
  } catch (error) {
    const mismatch = findSystemdServiceAccountMismatch(error);
    if (!mismatch) {
      throw error;
    }
    // A system unit running as another account only blocks conversion when it
    // serves the same installation root being updated. Host-path inequality
    // alone does not prove separation: systemd filesystem mappings (BindPaths,
    // RootDirectory, ...) can mount the running root into the foreign unit's
    // view, so its ExecStart then names a path the unit never executes. An
    // existing forwarding marker can also redirect a raw entrypoint inside the
    // running root to a release under a different root. Require the host
    // filesystem view and a raw tree disjoint from the running root before
    // trusting a different resolved root.
    const foreign = {
      programArguments: mismatch.programArguments,
      workingDirectory: mismatch.workingDirectory,
      sourcePath: mismatch.unitPath,
    };
    if (
      (await foreignSystemUnitExecutesHostPaths(service, params.env, mismatch)) &&
      !(await gatewayServiceCommandOverlapsRawTree(params.runningRoot, foreign)) &&
      (await gatewayServiceCommandMatchesRoot(params.runningRoot, foreign)) === false
    ) {
      return;
    }
    throw error;
  }
  if (!command || (await gatewayServiceCommandMatchesRoot(params.runningRoot, command)) !== true) {
    return;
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
    return;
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

// Re-read the refusing system unit requiring a host-filesystem view. The
// systemd reader validates its filesystem mappings (BindPaths, RootDirectory,
// ...) before the account check, so this read reports the account mismatch only
// when the unit really executes host paths. Mappings, unreadable definitions
// and inspection failures keep the original refusal.
async function foreignSystemUnitExecutesHostPaths(
  service: GatewayService,
  env: NodeJS.ProcessEnv,
  mismatch: SystemdServiceAccountMismatch,
): Promise<boolean> {
  try {
    await service.readCommand(env, {
      systemdReadTarget: {
        scope: "system",
        unitName: mismatch.unitName,
        unitPath: mismatch.unitPath,
      },
      requireEffective: true,
      requireHostLauncher: true,
    });
    return true;
  } catch (error) {
    return findSystemdServiceAccountMismatch(error) !== undefined;
  }
}
