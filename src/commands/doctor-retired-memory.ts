import { existsSync } from "node:fs";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import type { PluginDoctorStateMigrationContext } from "../plugins/doctor-contract-module.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "../plugins/public-surface-loader.js";
import { stateEngineInput } from "../state/openclaw-state-db-engine-input.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { DoctorStartupMigration } from "./doctor-startup-migrations.js";

type Result = { changes: string[]; warnings: string[] };
type RetiredMemoryContract = {
  planRetiredMemoryState(input: {
    config: OpenClawConfig;
    env: NodeJS.ProcessEnv;
    context: PluginDoctorStateMigrationContext;
  }): Promise<{
    files: string[];
    databases: string[];
    databaseWork: boolean;
    preview: string[];
    apply(): Promise<Result>;
  }>;
  reportReview(
    dir: string,
    context: PluginDoctorStateMigrationContext,
  ): {
    matches(relative: string, hash: string): Promise<boolean>;
    pending(): Promise<Map<string, string>>;
    settle(relative: string, hash: string): Promise<void>;
  };
};

export function retiredMemoryOwner(env: NodeJS.ProcessEnv) {
  const contract = loadBundledPluginPublicArtifactModuleFromCandidatesSync<RetiredMemoryContract>({
    dirName: "memory-core",
    artifactCandidates: ["doctor-contract-api.js"],
    env,
  });
  if (!contract) {
    return undefined;
  }
  const context: PluginDoctorStateMigrationContext = {
    runAgentWorker: async (agentId, operation) => {
      const { runDoctorAgentWorker } = await import("../infra/doctor-agent-worker.js");
      await runDoctorAgentWorker(env, agentId, operation);
    },
    openPluginStateKeyedStore: (options) =>
      createPluginStateKeyedStore("memory-core", { ...options, env }),
  };
  return {
    plan: (config: OpenClawConfig) => contract.planRetiredMemoryState({ config, env, context }),
    reports: (workspaceDir: string) => contract.reportReview(workspaceDir, context),
  };
}

export async function planRetiredMemoryStartup(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<DoctorStartupMigration | undefined> {
  const databasePath = resolveOpenClawStateSqlitePath(env);
  const owner = retiredMemoryOwner(env);
  if (!owner) {
    return undefined;
  }
  const plan = await owner.plan(cfg);
  let prepared = false;
  async function prepareBackup() {
    const changes: string[] = [];
    if (!plan.databaseWork) {
      return { changes, warnings: [] };
    }
    const postgres = stateEngineInput() !== undefined;
    const present = existsSync(databasePath);
    if (postgres && !present) {
      throw new Error(
        "Cannot back up PostgreSQL memory state without its original database anchor. Restore the anchor before retirement.",
      );
    }
    if (!prepared && present) {
      const { getDoctorMigrationFullBackup } =
        await import("../infra/update-doctor-migration-attribution.js");
      const pending = [databasePath, ...plan.databases].filter(
        (db) => (db === databasePath && postgres) || !getDoctorMigrationFullBackup(db),
      );
      if (pending.length) {
        const { backupDoctorMigrationDatabases } = await import("./doctor-migration-backup.js");
        const backup = await backupDoctorMigrationDatabases({
          env,
          databasePaths: pending,
          pendingDatabasePaths: pending,
        });
        if (backup.warnings.length) {
          throw new Error(backup.warnings.join("\n"));
        }
        changes.push(...backup.changes);
        prepared = true;
      }
    }
    return { changes, warnings: [] };
  }
  return {
    id: "retired-memory-state",
    pending: plan.preview.length ? "work" : "none",
    databasePaths: plan.databaseWork ? [databasePath, ...plan.databases] : [],
    fileTargets: plan.files.map((file) => ({ path: file, engine: "file" as const })),
    prepareBackup,
    async apply() {
      const current = await owner.plan(cfg);
      if (
        (current.databaseWork && !plan.databaseWork) ||
        current.databases.some((db) => !plan.databases.includes(db)) ||
        current.files.some((file) => !plan.files.includes(file))
      ) {
        throw new Error("Retired memory sources changed after backup planning. Retry startup.");
      }
      const { changes } = await prepareBackup();
      const result = await current.apply();
      return { changes: [...changes, ...result.changes], warnings: result.warnings };
    },
  };
}
