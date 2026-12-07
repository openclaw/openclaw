import { randomUUID } from "node:crypto";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import {
  NODE_SERVICE_KIND,
  resolveNodeServiceIdentityEnvironment,
} from "../../daemon/constants.js";
import { resolveNodeService } from "../../daemon/node-service.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import {
  gatewayServiceCommandMatchesRoot,
  resolveServiceEntrypointIndex,
} from "../../daemon/service-layout.js";
import { withGatewayServiceOperationLock } from "../../daemon/service-operation-lock.js";
import type { GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { getRootOptionAwareCommandPath } from "../../infra/cli-root-options.js";
import { resolveGatewayPlatformSupervisor } from "../../infra/gateway-supervision.js";
import { isPathStrictlyInside } from "../../infra/path-guards.js";
import { inspectSelfAndAncestorPidsSync } from "../../infra/restart-stale-pids.js";
import { resolveUpdateSqlitePath } from "../../infra/update-database-path.js";
import { updateInstallRootsMatch } from "../../infra/update-install-root.js";
import { CommandProcessCleanupError } from "../../process/exec-result.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { createNullWriter } from "../../shared/null-writer.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { isNodeOnlyUpdateInstallation } from "../../update/installation-identity.js";
import { formatCliCommand } from "../command-format.js";
import { resolveNodeRunner, type UpdateCommandOptions, UpdatePreMutationError } from "./shared.js";
import { withUpdateCommandExecutorChild } from "./update-command-executor.js";
import { prepareUpdateCommandNativeGate } from "./update-command-native-gate.js";
import {
  stripGatewayServiceMarkerEnv,
  resolveUpdatedInstallCommandEnv,
} from "./update-command-service-env.js";

export type StoppedUpdateNode = { packageRoot: string; sourcePath: string };

function sharesState(env: NodeJS.ProcessEnv, command: GatewayServiceCommandConfig | null) {
  return (
    command?.environment?.OPENCLAW_SERVICE_KIND === NODE_SERVICE_KIND &&
    resolveUpdateSqlitePath(resolveStateDir(mergeGatewayServiceEnv(env, command))) ===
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
    !sharesState(env, command) ||
    command.sourcePath !== stop.sourcePath ||
    command.foreignServiceAccount ||
    command.environment?.OPENCLAW_WRAPPER
  ) {
    return false;
  }
  const index = resolveServiceEntrypointIndex(command.programArguments);
  if (index === undefined) {
    return false;
  }
  const entry = command.programArguments[index];
  if (!entry) {
    return false;
  }
  const [noun, action] = getRootOptionAwareCommandPath(
    ["node", ...command.programArguments.slice(index)],
    2,
  );
  // Physical equality alone would also admit a service pinned to the previous immutable release.
  return (
    noun === "node" &&
    action === "run" &&
    isPathStrictlyInside(stop.packageRoot, entry) &&
    (await gatewayServiceCommandMatchesRoot(stop.packageRoot, command)) === true
  );
}

/** Non-owners still refuse before the Gateway stops. Only the selected package may park its node. */
export async function prepareUpdateNodeStop(params: {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  packageRoot?: string;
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
    return undefined;
  }
  const stop =
    packageRoot && command?.sourcePath
      ? {
          packageRoot,
          sourcePath: command.sourcePath,
        }
      : undefined;
  if (
    !stop ||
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
            "Cannot verify that the node service belongs to the package being updated. The service was not stopped.",
          );
        }
        const state = await service.readRuntime(env, { timeoutMs });
        if (state.status === "stopped") {
          return;
        }
        if (state.status !== "running" || state.pid !== runtime.pid) {
          throw new Error(
            "The service manager could not confirm the original running node process. The service was not stopped.",
          );
        }
        const ancestry = inspectSelfAndAncestorPidsSync(timeoutMs, { requireVerifiedParent: true });
        if (
          !state.pid ||
          !ancestry.complete ||
          ancestry.pids.has(state.pid) ||
          env.OPENCLAW_SERVICE_KIND === NODE_SERVICE_KIND
        ) {
          throw new Error(
            "Run this update from outside the node service so it can stop and restart.",
          );
        }
        if (
          process.platform !== "linux" &&
          !current?.startupEntryPaths?.length &&
          !(await service.isEnabled?.({
            env: { ...env, ...resolveNodeServiceIdentityEnvironment(env) },
            timeoutMs,
          }))
        ) {
          throw new Error(
            "The node service is disabled; the update will not stop it and change its startup policy.",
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

/** Use the installed CLI's native node start. Only it may open the newly migrated config/state. */
export async function restoreUpdateNode(
  stop: StoppedUpdateNode,
  root: string,
  run: UpdateCommandOptions["run"],
  assertCurrent: () => void,
  timeoutMs: number,
  nodeRunner = resolveNodeRunner(),
) {
  const env = run?.env ?? process.env;
  const service = resolveNodeService();
  const verify = async () => {
    const command = await service.readCommand(env, { requireEffective: true, timeoutMs });
    if (!updateInstallRootsMatch(root, stop.packageRoot) || !(await ownsNode(env, command, stop))) {
      throw new Error(
        "The node service no longer belongs to the updated package; it was not started.",
      );
    }
    if (
      process.platform !== "linux" &&
      !command?.startupEntryPaths?.length &&
      !(await service.isEnabled?.({
        env: { ...env, ...resolveNodeServiceIdentityEnvironment(env) },
        timeoutMs,
      }))
    ) {
      throw new Error("The node service was disabled during the update; it was not started.");
    }
  };
  const fence = run?.executorFence;
  if (!fence) {
    throw new Error("Restoring the node requires the original package update executor.");
  }
  assertCurrent();
  const started = await withUpdateCommandExecutorChild(fence, root, async (_grant, bind) => {
    const gate = prepareUpdateCommandNativeGate(randomUUID(), [
      stripGatewayServiceMarkerEnv(resolveUpdatedInstallCommandEnv({ processEnv: env })),
    ]);
    const result = await runCommandWithTimeout(
      [
        ...gate.argv,
        nodeRunner,
        path.join(stop.packageRoot, "openclaw.mjs"),
        "node",
        "start",
        "--json",
      ],
      {
        baseEnv: {},
        env: gate.env,
        cwd: root,
        input: gate.input,
        prepareInput: verify,
        beforeInput: bind,
        timeoutMs,
        killProcessTree: true,
        requireProcessTreeExtinction: true,
      },
    );
    if (result.cleanup === "uncertain" || result.cleanup === "forced") {
      throw new CommandProcessCleanupError();
    }
    return (
      result.code === 0 &&
      result.termination === "exit" &&
      !result.outputErrorStream &&
      !result.outputLimitExceeded
    );
  });
  assertCurrent();
  // A refused start is an operation result, not a failure to settle the child executor.
  if (!started) {
    throw new Error(
      "The installed CLI could not start the node service. Check openclaw node status.",
    );
  }
  if ((await service.readRuntime(env, { timeoutMs })).status !== "running") {
    throw new Error("The service manager did not confirm that the node restarted.");
  }
}
