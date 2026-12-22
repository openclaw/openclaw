import fs from "node:fs/promises";
import path from "node:path";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.js";
import { visitConfigValueTree } from "../config/value-tree.js";
import { resolveUserPath } from "../infra/home-dir.js";

export async function cleanupGatewayRetiredPluginArtifacts(params: {
  log: {
    info: (message: string) => void;
    warn: (message: string) => void;
  };
  startupInstallPaths: Iterable<string>;
  startupConfig: OpenClawConfig;
  signal: AbortSignal;
  assertCurrent: () => void;
}): Promise<void> {
  const assertCurrent = () => {
    params.signal.throwIfAborted();
    params.assertCurrent();
  };
  assertCurrent();
  try {
    const [
      { hasRetainedManagedNpmInstallCandidates, cleanupRetainedManagedNpmInstallGenerations },
      captures,
      { hasPluginNativeCaptureCleanupCandidates },
      { listAbandonedPluginInstalls },
      paths,
    ] = await Promise.all([
      import("../plugins/managed-npm-retention.js"),
      import("../plugins/plugin-source-capture-report.js"),
      import("../plugins/plugin-source-capture-directory.js"),
      import("../plugins/abandoned-installs.js"),
      import("../config/paths.js"),
    ]);
    assertCurrent();
    const stateDir = paths.resolveStateDir();
    const warnedScanDirs = new Set<string>();
    const findAbandonedInstalls = () =>
      listAbandonedPluginInstalls({
        onError: (error, directory) => {
          if (warnedScanDirs.has(directory)) {
            return;
          }
          warnedScanDirs.add(directory);
          params.log.warn(
            `failed to look for unfinished plugin installs in ${directory}: ${String(error)}`,
          );
        },
      }).catch((error: unknown) => {
        params.log.warn(`failed to look for unfinished plugin installs: ${String(error)}`);
        return [];
      });
    const [abandonedInstalls, ...candidates] = await Promise.all([
      findAbandonedInstalls(),
      hasRetainedManagedNpmInstallCandidates(),
      hasPluginNativeCaptureCleanupCandidates(stateDir),
    ]);
    assertCurrent();
    if (abandonedInstalls.length === 0 && !candidates.some(Boolean)) {
      return;
    }
    const [
      { withPluginArtifactCleanupLease },
      { createPluginCache, withPluginCache },
      { preparePersistedInstalledPluginIndexCacheEntry },
      recordsModule,
    ] = await Promise.all([
      import("../plugins/plugin-lifecycle-lease.js"),
      import("../plugins/plugin-cache.js"),
      import("../plugins/installed-plugin-index-record-state.js"),
      import("../plugins/installed-plugin-index-records.js"),
    ]);
    assertCurrent();
    await withPluginArtifactCleanupLease(
      { signal: params.signal, assertCurrent },
      async (assertOwned) => {
        let removedInstalls = 0;
        for (const directory of await findAbandonedInstalls()) {
          await assertOwned();
          try {
            await fs.rm(directory, { recursive: true, force: true });
            removedInstalls += 1;
          } catch (error) {
            params.log.warn(
              `failed to clean unfinished plugin install ${directory}: ${String(error)}`,
            );
          }
        }
        if (removedInstalls > 0) {
          params.log.info(`cleaned ${removedInstalls} unfinished plugin install(s)`);
        }
        await using cache = createPluginCache();
        await withPluginCache(cache, async () => {
          const installedIndex = await preparePersistedInstalledPluginIndexCacheEntry({ stateDir });
          const assertInventoryCurrent = async () => {
            await assertOwned();
            installedIndex.assertCurrent();
          };
          await assertInventoryCurrent();
          const records = await recordsModule.loadInstalledPluginIndexInstallRecords({ stateDir });
          const reclaimed = await captures.pruneUnreferencedPluginNativeCaptures(
            stateDir,
            assertInventoryCurrent,
            process.env,
            { startup: true, installedIndex },
          );
          for (const warning of reclaimed.warnings) {
            params.log.warn(warning);
          }
          await assertInventoryCurrent();
          const configuredPaths: string[] = [];
          visitConfigValueTree([params.startupConfig, getRuntimeConfigSnapshot()], (value) => {
            if (typeof value === "string") {
              const trimmed = value.trim();
              if (
                path.isAbsolute(trimmed) ||
                trimmed.startsWith("~/") ||
                trimmed.startsWith("~\\")
              ) {
                configuredPaths.push(resolveUserPath(trimmed));
              }
            }
            return true;
          });
          const removedGenerations = await cleanupRetainedManagedNpmInstallGenerations({
            assertCurrent: assertInventoryCurrent,
            activeInstallPaths: [
              ...params.startupInstallPaths,
              ...configuredPaths,
              ...Object.values(records).flatMap((record) =>
                record.installPath ? [record.installPath] : [],
              ),
            ],
            onError: (error, projectRoot) =>
              params.log.warn(
                `failed to clean retained npm generation ${projectRoot}: ${String(error)}`,
              ),
          });
          if (removedGenerations > 0) {
            params.log.info(`cleaned ${removedGenerations} retained npm plugin generation(s)`);
          }
          if (reclaimed.removed.length > 0) {
            params.log.info(`cleaned ${reclaimed.removed.length} retired native plugin capture(s)`);
          }
        });
      },
    );
  } catch (error) {
    assertCurrent();
    params.log.warn(`retired plugin cleanup unavailable: ${String(error)}`);
  }
}
