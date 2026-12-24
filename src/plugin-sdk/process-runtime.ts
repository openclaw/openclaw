export { createBoundedLineFramer } from "../process/bounded-line-framer.js";
export { stripGatewayAllocatorEnv } from "../process/child-env.js";
export { SUPERVISOR_HINT_ENV_VARS } from "../infra/supervisor-markers.js";
export { AGENT_GIT_CONFIG_PARAMETERS } from "../infra/git-maintenance-env.js";
export {
  resolveNodeRuntimeExecutable,
  resolveNodeRuntimeExecutableAsync,
} from "../infra/node-runtime-executable.js";
export { resolveLaunchableNodePath } from "../infra/stable-node-path.js";
export { holdPackageReleaseLeaseForModule } from "../infra/package-release-lease.js";

export function pendingReleaseTrial(signal: AbortSignal) {
  if (process.env.OPENCLAW_LAUNCHER_IPC !== "1" || !process.send) {
    return undefined;
  }
  return import("../update/store.js").then(async ({ readTrial, launcherTrial }) => {
    const active = await readTrial();
    if (active?.phase !== "trial") {
      return undefined;
    }
    const committed = launcherTrial({ signal }).then(async (trial) => {
      const { matchesUpdateRunId } = await import("../infra/update-run-activity.js");
      if (
        trial?.phase !== "committed" ||
        trial.outcome?.status !== "succeeded" ||
        !matchesUpdateRunId(active, trial.runId)
      ) {
        throw new Error("Release trial did not commit; retry after the Gateway restarts.");
      }
    });
    void committed.catch(() => {});
    return { committed };
  });
}
export { splitCommandArgs } from "../utils/shell-argv.js";
export {
  type CommandOptions,
  resolveCommandEnv,
  resolveProcessExitCode,
  runCommandBuffered,
  runCommandWithTimeout,
  runUtf8CommandWithTimeout,
  runExec,
  shouldSpawnWithShell,
  type SpawnResult,
} from "../process/exec.js";
export { withCommandProcessScope } from "../process/exec-spawn.js";
export { trySpawnDetachedBrokerStdio, type StdioBrokerGeneration } from "../process/spawn-utils.js";
export { prepareOomScoreAdjustedSpawn, spawnOomScoreAdjusted } from "../process/linux-oom-score.js";
export type { OomScoreAdjustedSpawn, OomWrapOptions } from "../process/linux-oom-score.js";
export {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
  resolveRuntimeWorkerUrl,
} from "../infra/runtime-worker-url.js";
export { resolvePackageRuntimeProcessEntrypointUrl } from "../infra/runtime-process-package-url.js";
export { createPluginRuntimeProcessEntrypoint } from "../infra/runtime-process-manifest.js";
export {
  resolveRuntimeDependencyEntrypointUrl,
  resolvePluginRuntimeProcessAssetUrl,
} from "../infra/runtime-process-dependency-url.js";
export { createCpuTrackedWorker } from "../infra/worker-cpu.js";
export { WorkerTaskError, WorkerTaskPool } from "../infra/worker-task-pool.js";
export { serveWorkerTasks } from "../infra/worker-task-server.js";
export type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
export type { WorkerTaskResponse } from "../infra/worker-task-pool.js";
export { killProcessTree, signalProcessTree } from "../process/kill-tree.js";
export { reapOrphanedProcesses } from "../process/orphaned-process.js";
export {
  spawnTerminalPty,
  type TerminalPtyHandle,
  type TerminalPtySpawnParams,
  type TerminalPtySubscription,
} from "../process/terminal-pty.js";
export {
  getFileLockProcessStartTime,
  isPidAlive,
  isPidDefinitelyDead,
} from "../shared/pid-alive.js";
export { prepareSecretInputStdio, type SpawnStdioEntry } from "../process/spawn-secret-input.js";

export {
  createOwnedStdioProcess,
  closeOwnedStdioProcess,
  OwnedStdioCleanupError,
  type OwnedStdioProcess,
  type OwnedStdioProcessOptions,
} from "../process/owned-stdio.js";

export {
  DarwinProcessInspectionError,
  readDarwinProcessSnapshot,
  readDarwinProcessTree,
  readDarwinProcessCommandLine,
  type DarwinProcess,
} from "../process/darwin-process-inspection.js";
