import fs from "node:fs";
import { walkDirectory } from "@openclaw/fs-safe/walk";
import { resolveAgentPortRoots } from "../infra/database-engine/agent-port.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import {
  inspectDatabaseStore,
  type DatabaseStoreDiagnostic,
} from "../infra/database-engine/diagnostics.js";
import { listLocalDatabaseDiagnosticStores } from "../infra/database-engine/local-diagnostics.js";
import type { BackupEngine } from "../infra/database-engine/physical-store.js";
import { databasePortProviders } from "../infra/database-engine/port-provider.js";
import { describeDatabaseEngineSelection } from "../infra/database-engine/report.js";
import { resolveStatePortRoots } from "../infra/database-engine/state-port.js";
import type { DatabaseEngineSelection } from "../infra/database-engine/types.js";
import { withSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker.js";
import { serveWorkerTasks } from "../infra/worker-task-server.js";
import { loadBundledPluginManifestRegistry } from "../plugins/manifest-registry-build.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { withPluginSourceCaptureStorage } from "../plugins/plugin-source-capture-context.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { withOpenClawStateDatabaseReadSnapshot } from "../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type {
  DoctorDatabaseEngineInspection,
  DoctorDatabaseEngineInspectionInput,
} from "./doctor-database-engine-inspection.types.js";
import { inspectDoctorDatabaseLegacyMigrations } from "./doctor-database-legacy-inspection.js";

serveWorkerTasks<DoctorDatabaseEngineInspection, DoctorDatabaseEngineInspectionInput>(
  async ({ agentSnapshot, ...input }, _channel, control) => {
    const env = { ...input.env, OPENCLAW_STATE_DIR: input.stateDir };
    const stores: DatabaseStoreDiagnostic[] = [];
    const result: DoctorDatabaseEngineInspection = {
      observed: {},
      stateRoots: [],
      discoveryFailed: false,
      stores,
    };
    let selection: DatabaseEngineSelection | undefined;
    try {
      selection = await resolveDatabaseEngineSelection(input.config, env);
    } catch {
      result.discoveryFailed = true;
    }
    const inspect = async () => {
      let plugins: Pick<ReturnType<typeof resolvePluginMetadataSnapshot>, "plugins">;
      try {
        plugins = resolvePluginMetadataSnapshot({ ...input, env });
      } catch {
        result.discoveryFailed = true;
        try {
          plugins = loadBundledPluginManifestRegistry({ env });
        } catch {
          plugins = { plugins: [] };
        }
      }
      const legacy = await inspectDoctorDatabaseLegacyMigrations({ ...input, env });
      const inspected = new Set<string>();
      let inspectLast: (() => Promise<void>) | undefined;
      for (const family of describeDatabaseEngineSelection(input.config)) {
        const provider = databasePortProviders.find((entry) => entry.id === family.id);
        if (!provider) {
          continue;
        }
        let roots: readonly string[];
        try {
          roots = await provider.resolveRoots({ ...input, env, plugins });
        } catch {
          result.discoveryFailed = true;
          roots =
            family.id === "state"
              ? resolveStatePortRoots(input)
              : family.id === "agent"
                ? await resolveAgentPortRoots({ ...input, env }, [])
                : [];
        }
        const files = new Set<string>();
        const unreadableRoots = new Set<string>();
        let hasPhysicalStore = false;
        for (const root of roots) {
          try {
            const stat = fs.statSync(root, { throwIfNoEntry: false });
            if (stat?.isFile()) {
              files.add(fs.realpathSync(root));
              hasPhysicalStore = true;
            } else if (!stat && root.endsWith(".sqlite")) {
              files.add(root);
            } else if (stat?.isDirectory()) {
              const walked = await walkDirectory(root, {
                symlinks: "include",
                include: (entry) =>
                  (entry.kind === "file" || entry.kind === "symlink") &&
                  entry.path.endsWith(".sqlite"),
              });
              if (walked.failedDirs.length) {
                result.discoveryFailed = true;
                for (const failure of walked.failedDirs) {
                  files.add(failure.path);
                  unreadableRoots.add(failure.path);
                }
              }
              for (const entry of walked.entries) {
                try {
                  files.add(fs.realpathSync(entry.path));
                  hasPhysicalStore = true;
                } catch {
                  result.discoveryFailed = true;
                  files.add(entry.path);
                  unreadableRoots.add(entry.path);
                }
              }
            }
          } catch {
            result.discoveryFailed = true;
            files.add(root);
            unreadableRoots.add(root);
          }
        }
        let descriptor: Awaited<ReturnType<typeof provider.loadDescriptor>> | undefined;
        if (hasPhysicalStore) {
          try {
            descriptor = await provider.loadDescriptor(
              plugins.plugins.find((plugin) => plugin.id === provider.id),
            );
          } catch {
            result.discoveryFailed = true;
          }
        }
        for (const file of files.size ? [...files].toSorted() : [null]) {
          if (file && inspected.has(file)) {
            continue;
          }
          if (file) {
            inspected.add(file);
          }
          const index = stores.length;
          const inspectFile = async (directory?: string) => {
            const diagnostic = await inspectDatabaseStore({
              family: family.id,
              path: file,
              agentSnapshotDirectory: directory,
              configured: {
                default: family.default,
                override: family.override,
                effective: family.effective,
                fixedLocal: family.fixedLocal,
              },
              descriptor,
              postgres: selection?.postgres,
              inspectionError: file && unreadableRoots.has(file) ? "unreadable-root" : undefined,
            });
            diagnostic.legacyMigrations = legacy[family.id] ?? { state: "unknown", pending: [] };
            if (diagnostic.legacyMigrations.state !== "none") {
              diagnostic.nextSteps.push(
                "Run openclaw doctor --fix before database port; enable any named disabled plugin for repair.",
              );
            }
            stores.splice(index, 0, diagnostic);
            if (diagnostic.observed !== "unknown") {
              const engines = (result.observed[family.id] ??= []);
              if (!engines.includes(diagnostic.observed)) {
                engines.push(diagnostic.observed);
              }
            }
            if (family.id === "state" && file && diagnostic.observed !== "unknown") {
              const physical: BackupEngine =
                diagnostic.observed === "sqlite"
                  ? { engine: "sqlite" }
                  : {
                      engine: "postgres",
                      namespace: diagnostic.namespace!,
                      storeId: diagnostic.storeId!,
                    };
              result.stateRoots.push({ path: file, physical });
            }
          };
          if (family.id === "agent" && files.size === 1 && agentSnapshot?.source === file) {
            inspectLast = () => inspectFile(agentSnapshot.directory);
          } else {
            await inspectFile();
          }
        }
      }
      for (const local of listLocalDatabaseDiagnosticStores()) {
        let file: string | null = null;
        try {
          file = await local.resolvePath(env);
        } catch {
          result.discoveryFailed = true;
        }
        stores.push(
          await inspectDatabaseStore({
            family: local.id,
            path: file,
            schemaVersion: local.resolveSchemaVersion ? await local.resolveSchemaVersion() : null,
            configured: {
              default: input.config.database?.engine ?? "sqlite",
              override: null,
              effective: "sqlite",
              fixedLocal: true,
            },
          }),
        );
      }
      await inspectLast?.();
    };
    const inspectState = () => {
      if (selection?.effectiveEngines.state !== "sqlite") {
        return inspect();
      }
      try {
        const pathname = resolveOpenClawStateSqlitePath(env);
        if (!fs.statSync(pathname, { throwIfNoEntry: false })?.isFile()) {
          return inspect();
        }
        fs.accessSync(pathname, fs.constants.R_OK);
      } catch {
        return inspect();
      }
      return withOpenClawStateDatabaseReadSnapshot(inspect, { env, preferLiveOwner: true });
    };
    const pluginCache = createPluginCache();
    await control.runNativeSection(async () => {
      try {
        await withPluginCache(pluginCache, () =>
          withPluginSourceCaptureStorage({ stateDir: input.stateDir, placement: "temporary" }, () =>
            withArtifactPreservingStateReads(
              () =>
                withSqliteReadOnlyWorkerScope(
                  () =>
                    selection
                      ? withDatabaseEngineSelection(selection, inspectState)
                      : inspectState(),
                  { signal: control.signal, deadlineOwnedByCaller: true },
                ),
              { agentDatabases: true },
            ),
          ),
        );
      } finally {
        await retirePluginCache(pluginCache, undefined, { waitForSettlement: true });
      }
    });
    return result;
  },
);
