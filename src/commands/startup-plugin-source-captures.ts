import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveStateDir } from "../config/state-dir.js";
import { ignoreMissingPath } from "../infra/errno.js";
import {
  resolvePluginSourceCaptureFallbackPrefix,
  managedPluginCaptureRoots,
} from "../plugins/plugin-source-capture-path.js";
import { isArtifactPreservingStateRead } from "../state/openclaw-state-db-readonly.js";

async function hasCaptureDirectories(stateDir: string, directories: string[]): Promise<boolean> {
  for (const directory of directories) {
    if (await fs.access(directory).then(() => true, ignoreMissingPath)) {
      return true;
    }
  }
  const prefix = resolvePluginSourceCaptureFallbackPrefix(stateDir);
  try {
    for await (const entry of await fs.opendir(tmpdir())) {
      if (entry.isDirectory() && entry.name.startsWith(prefix)) {
        return true;
      }
    }
  } catch (error) {
    ignoreMissingPath(error);
  }
  return false;
}

export async function cleanupStartupPluginSourceCaptures(env = process.env): Promise<void> {
  if (isArtifactPreservingStateRead()) {
    return;
  }
  const stateDir = resolveStateDir(env);
  try {
    const directories = (await managedPluginCaptureRoots(stateDir)).map((root) => root.directory);
    if (!(await hasCaptureDirectories(stateDir, directories))) {
      return;
    }
    const [
      { withDoctorSqliteMaintenanceLock, DoctorSqliteMaintenanceLockUnavailableError },
      { pruneUnreferencedPluginNativeCaptures },
      { isGatewayLifecycleContentionError },
    ] = await Promise.all([
      import("./doctor-sqlite-maintenance-lock.js"),
      import("../plugins/plugin-source-capture-report.js"),
      import("../infra/gateway-lock.js"),
    ]);
    const result = await withDoctorSqliteMaintenanceLock({
      env,
      operation: "plugin source cleanup",
      protectedPaths: directories,
      run: (authority) =>
        pruneUnreferencedPluginNativeCaptures(stateDir, () => authority.assertCurrent(), env, {
          startup: true,
        }),
    }).catch((error: unknown) => {
      if (
        error instanceof DoctorSqliteMaintenanceLockUnavailableError &&
        isGatewayLifecycleContentionError(error.cause)
      ) {
        return undefined;
      }
      throw error;
    });
    if (result?.warnings.length) {
      process.emitWarning(`Plugin source capture startup cleanup: ${result.warnings.join("; ")}`);
    }
  } catch (error) {
    process.emitWarning(`Plugin source capture startup cleanup deferred: ${String(error)}`);
  }
}
