import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import {
  NODE_SERVICE_KIND,
  resolveNodeServiceIdentityEnvironment,
} from "../../daemon/constants.js";
import { resolveNodeService } from "../../daemon/node-service.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { resolveServiceEntrypoint } from "../../daemon/service-layout.js";
import { withGatewayServiceOperationLock } from "../../daemon/service-operation-lock.js";
import type { GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import { classifyOpenClawArgv } from "../../infra/gateway-process-argv.js";
import { resolveGatewayPlatformSupervisor } from "../../infra/gateway-supervision.js";
import { isPathStrictlyInside } from "../../infra/path-guards.js";
import { inspectSelfAndAncestorPidsSync } from "../../infra/restart-stale-pids.js";
import { resolveUpdateSqlitePath } from "../../infra/update-database-path.js";
import { updateInstallRootsMatch } from "../../infra/update-install-root.js";
import { createNullWriter } from "../../shared/null-writer.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { isNodeOnlyUpdateInstallation } from "../../update/installation-identity.js";
import { formatCliCommand } from "../command-format.js";
import { UpdatePreMutationError } from "./shared.js";

export type StoppedUpdateNode = { packageRoot: string; sourcePath: string; startupEntry?: true };

function sharesState(env: NodeJS.ProcessEnv, command: GatewayServiceCommandConfig | null) {
  const serviceEnv = mergeGatewayServiceEnv(env, command);
  return (
    command &&
    serviceEnv.OPENCLAW_SERVICE_KIND === NODE_SERVICE_KIND &&
    resolveUpdateSqlitePath(resolveStateDir(serviceEnv)) ===
      resolveUpdateSqlitePath(resolveStateDir(env))
  );
}

async function ownsNode(
  env: NodeJS.ProcessEnv,
  command: GatewayServiceCommandConfig | null,
  stop: StoppedUpdateNode,
) {
  if (
    !command ||
    command.foreignServiceAccount ||
    command.sourcePath !== stop.sourcePath ||
    !sharesState(env, command) ||
    command.environment?.OPENCLAW_WRAPPER
  ) {
    return false;
  }
  const entry = resolveServiceEntrypoint(command);
  const identity = classifyOpenClawArgv(command.programArguments, {
    command: "node",
    requirePackageIdentity: true,
  });
  // A definition pinned to an immutable release would restart old code after the package slot moved.
  return (
    !!entry &&
    isPathStrictlyInside(stop.packageRoot, entry) &&
    identity.kind === "openclaw" &&
    identity.packageIdentity?.root === (await fs.realpath(stop.packageRoot)) &&
    !(await fs
      .lstat(path.join(resolveStateDir(env), "node-runtime", "current"))
      .catch(ignoreMissingPath))
  );
}

/** Non-owners still refuse before the Gateway stops. Only the selected package may park its node. */
export async function prepareUpdateNodeStop(params: {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  packageRoot?: string;
  canFinalize: boolean;
  assertCurrent: () => void;
  onStopped: (stop: StoppedUpdateNode) => void;
}) {
  const { env, timeoutMs, packageRoot, assertCurrent } = params;
  const service = resolveNodeService();
  const [command, runtime] = await Promise.all([
    service.readCommand(env, { timeoutMs }).catch(() => null),
    service.readRuntime(env, { timeoutMs }).catch(() => undefined),
  ]);
  if (runtime?.status !== "running" || !sharesState(env, command)) {
    return;
  }
  const stop =
    packageRoot && command?.sourcePath
      ? {
          packageRoot,
          sourcePath: command.sourcePath,
          ...(command.startupEntryPaths?.length ? { startupEntry: true as const } : {}),
        }
      : undefined;
  if (
    !stop ||
    !params.canFinalize ||
    resolveGatewayPlatformSupervisor(env) ||
    !(await ownsNode(env, command, stop)) ||
    !(await isNodeOnlyUpdateInstallation(env))
  ) {
    const pid = runtime.pid ? ` (PID ${runtime.pid})` : "";
    throw new UpdatePreMutationError(
      "database-migration-owner-live",
      `This update's Doctor needs exclusive access to ${resolveOpenClawStateSqlitePath(env)}, but the node host service${pid} keeps it open and this update cannot safely restart it. Run ${formatCliCommand("openclaw node stop", env)}, rerun ${formatCliCommand("openclaw update", env)}, then run ${formatCliCommand("openclaw node start", env)}. Nothing was stopped or replaced.`,
    );
  }
  return () =>
    withGatewayServiceOperationLock(
      { ...env, ...resolveNodeServiceIdentityEnvironment(env) },
      async () => {
        const current = await service.readCommand(env, { requireEffective: true, timeoutMs });
        if (!(await ownsNode(env, current, stop))) {
          throw new Error(
            "The node service installation changed before the update; it was not stopped.",
          );
        }
        const state = await service.readRuntime(env, { timeoutMs });
        if (state.status === "stopped") {
          return;
        }
        if (state.status !== "running" || state.pid !== runtime.pid) {
          throw new Error("The node service changed before the update; it was not stopped.");
        }
        if (
          env.OPENCLAW_SERVICE_KIND === NODE_SERVICE_KIND ||
          (state.pid && inspectSelfAndAncestorPidsSync(timeoutMs).pids.has(state.pid))
        ) {
          throw new Error(
            "Run this update from outside the node service so it can stop and restart.",
          );
        }
        assertCurrent();
        await service.stop({
          env,
          stdout: createNullWriter(),
          assertCurrent,
          onMutation: () => params.onStopped(stop),
        });
        params.onStopped(stop);
      },
    );
}

/** Run in the finalizer that owns this database generation, never in an old migrated parent. */
export async function restoreUpdateNode(
  stop: StoppedUpdateNode,
  root: string,
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
  timeoutMs: number,
) {
  if (!updateInstallRootsMatch(root, stop.packageRoot)) {
    throw new Error("The active package changed; the node was not started.");
  }
  const service = resolveNodeService();
  const verify = async () => {
    if (
      !(await ownsNode(
        env,
        await service.readCommand(env, { requireEffective: true, timeoutMs }),
        stop,
      ))
    ) {
      throw new Error(
        "The node service no longer belongs to the updated package; it was not started.",
      );
    }
    assertCurrent();
  };
  await service.start({
    env,
    stdout: createNullWriter(),
    beforeMutation: verify,
    assertCurrent,
    preserveAutoStart: !stop.startupEntry,
  });
  if ((await service.readRuntime(env, { timeoutMs })).status !== "running") {
    throw new Error("The node service manager did not report a running node after start.");
  }
}
