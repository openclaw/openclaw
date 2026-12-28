import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveStateDir } from "../config/state-dir.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import {
  resolvePluginSourceCaptureFallbackPrefix,
  resolvePluginSourceCapturesDirectory,
} from "../plugins/plugin-source-capture-path.js";
import { isArtifactPreservingStateRead } from "../state/openclaw-state-db-readonly.js";

async function hasFallbackCaptureDirectory(stateDir: string): Promise<boolean> {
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
    const directories: string[] = [];
    const stateCaptureDir = resolvePluginSourceCapturesDirectory(stateDir);
    try {
      await (await fs.opendir(stateCaptureDir)).close();
      directories.push(stateCaptureDir);
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        process.emitWarning(
          `Plugin source capture startup cleanup deferred for ${stateCaptureDir}: ${String(error)}`,
        );
      }
    }
    if (directories.length === 0 && !(await hasFallbackCaptureDirectory(stateDir))) {
      return;
    }
    const [
      {
        assertDoctorSqliteMaintenancePathsNotAliased,
        withDoctorSqliteMaintenanceLock,
        DoctorSqliteMaintenanceLockUnavailableError,
      },
      { pruneUnreferencedPluginNativeCaptures },
      { isGatewayLifecycleContentionError },
    ] = await Promise.all([
      import("./doctor-sqlite-maintenance-lock.js"),
      import("../plugins/plugin-source-capture-report.js"),
      import("../infra/gateway-lock.js"),
    ]);
    // A redirected state root does not grant maintenance custody. Temporary
    // generations can be reclaimed independently under the same lock.
    const ownedDirectories = directories.filter((directory) => {
      try {
        assertDoctorSqliteMaintenancePathsNotAliased(
          "plugin source cleanup",
          [directory],
          [stateDir],
        );
        return true;
      } catch (error) {
        process.emitWarning(
          `Plugin source capture startup cleanup deferred for ${directory}: ${String(error)}`,
        );
        return false;
      }
    });
    if (
      directories.length > 0 &&
      ownedDirectories.length === 0 &&
      !(await hasFallbackCaptureDirectory(stateDir))
    ) {
      return;
    }
    const result = await withDoctorSqliteMaintenanceLock({
      env,
      operation: "plugin source cleanup",
      protectedPaths: ownedDirectories,
      run: (authority) =>
        pruneUnreferencedPluginNativeCaptures(stateDir, () => authority.assertCurrent(), env, {
          startup: true,
          // Prune only state roots covered by this invocation's maintenance lock.
          stateRoots: ownedDirectories,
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
