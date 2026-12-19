import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { captureRuntimeWorkerSource } from "../infra/runtime-worker-generation.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { hasUpdateDoctorMigrationCapture } from "../infra/update-doctor-migration-context.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import { resolveLaunchAgentGuiDomain } from "./launchd-runtime.js";
import { resolveDaemonRuntimePinStorePath } from "./runtime-pin-paths.js";
import {
  applyLaunchAgentOperatorDisable,
  type LaunchAgentOperatorDisableCommand,
} from "./runtime-pin-store.js";

async function runOperatorDisable(
  env: NodeJS.ProcessEnv,
  action: LaunchAgentOperatorDisableCommand["action"],
): Promise<boolean> {
  const command = {
    pathname: resolveDaemonRuntimePinStorePath(env),
    serviceTarget: `${resolveLaunchAgentGuiDomain()}/${resolveLaunchAgentLabel(env)}`,
    action,
  };
  // A captured Doctor migration owns its preimage and commit attribution in this isolate.
  if (hasUpdateDoctorMigrationCapture()) {
    return applyLaunchAgentOperatorDisable(command);
  }
  const { WorkerTaskPool } = await import("../infra/worker-task-pool.js");
  const pool = new WorkerTaskPool<LaunchAgentOperatorDisableCommand, boolean>({
    workerUrl: captureRuntimeWorkerSource(
      resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.launchAgentOperatorDisable),
    ).moduleUrl,
    maxWorkers: 1,
  });
  try {
    return await pool.run(command, {});
  } finally {
    await pool.close();
  }
}

export function isLaunchAgentOperatorDisabled(env: NodeJS.ProcessEnv): Promise<boolean> {
  return runOperatorDisable(env, "read");
}

export async function recordLaunchAgentOperatorDisable(env: NodeJS.ProcessEnv): Promise<void> {
  await runOperatorDisable(env, "record");
}

export async function clearLaunchAgentOperatorDisable(env: NodeJS.ProcessEnv): Promise<void> {
  await runOperatorDisable(env, "clear");
}
