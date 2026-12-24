import path from "node:path";
import { resolveOAuthDir } from "../config/paths.js";
import { createFormerDirectoryDatabaseMatcher } from "../config/sessions/former-directory-owner.js";
import type { OpenClawConfig } from "../config/types.js";
import { discoverBackupDatabasePaths } from "../infra/backup-sqlite-snapshot.js";
import { agentPortProvider } from "../infra/database-engine/agent-port.js";
import { DatabasePortError } from "../infra/database-engine/port-command.worker.js";
import { databasePortProviders } from "../infra/database-engine/port-provider.js";
import {
  listDatabaseEngineStores,
  selectDatabaseEngine,
  type DatabaseEngineId,
} from "../infra/database-engine/registry.js";
import { statePortProvider } from "../infra/database-engine/state-port.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { admitSqliteSchema, getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { openSqliteReadOnlyDatabase } from "../infra/sqlite-snapshot-source.js";
import { createPluginDoctorStateMigrationInput } from "../infra/state-migrations.plugin-doctor.js";
import type { PluginDoctorStateMigrationEntry } from "../plugins/doctor-contract-module.js";
import {
  readPluginDoctorContracts,
  PluginDoctorStateMigrationDeclarationError,
} from "../plugins/doctor-contract-registry.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { readBackupEngine } from "../snapshot/database-backup.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  privatePaths,
  type Context,
  type DatabasePortFamily,
} from "./doctor-database-port-context.js";
import { readReservedIncognitoKeyRepairState } from "./doctor-session-incognito-key-repair-state.js";
import {
  listReservedIncognitoKeys,
  listStoredIncognitoKeys,
} from "./doctor-session-incognito-key-repair.js";

class DatabasePortReservedIncognitoKeysError extends DatabasePortError {
  readonly code = "RESERVED_INCOGNITO_SESSION_KEYS";

  constructor(formerDirectoryDatabase?: string) {
    super(
      formerDirectoryDatabase
        ? `Database port cannot adopt ${formerDirectoryDatabase}: it is under a former agent directory, and its sessions or saved references to them use reserved-incognito session keys, which Doctor does not rename there. To port without its sessions, back up that agent directory, move it out of the state directory, run openclaw doctor --fix, then retry adoption.`
        : "Database port found unrepaired reserved-incognito session keys. Run openclaw doctor --fix on the SQLite installation, then retry adoption.",
    );
  }
}

function assertDatabasePortReservedIncognitoKeysRepaired(params: {
  paths: readonly string[];
  includeAgents: boolean;
  isFormerDirectoryDatabase: (sqlitePath: string) => boolean;
}): void {
  const formerSessions = new Map<string, string>();
  let agentKeysPending = false;
  const sharedKeys = new Set<string>();
  const referencedStores = new Set<string>();
  const statePaths: string[] = [];
  const agentPaths: string[] = [];
  let pending = false;
  for (const pathname of params.paths) {
    if (readBackupEngine(pathname).engine !== "sqlite") {
      continue;
    }
    using db = openSqliteReadOnlyDatabase(pathname);
    admitSqliteSchema(db);
    const tables = getAdmittedSqliteSchemaFacts(db)!.tables;
    if (statePortProvider.matchesSqlite(tables)) {
      statePaths.push(pathname);
    } else if (agentPortProvider.matchesSqlite(tables)) {
      agentPaths.push(pathname);
    }
  }
  const currentStores = new Set(
    agentPaths
      .filter((pathname) => !params.isFormerDirectoryDatabase(pathname))
      .map(resolveIdentityPathViaExistingAncestorSync),
  );
  for (const pathname of statePaths) {
    using db = openSqliteReadOnlyDatabase(pathname);
    const state = readReservedIncognitoKeyRepairState(db, (storePath) =>
      currentStores.has(storePath),
    );
    pending ||= state.renames.length > 0;
    state.reservedKeys.forEach((key) => sharedKeys.add(key));
    state.otherStoresWithReservedKeys.forEach((storePath) => referencedStores.add(storePath));
  }
  const referencedFormerStore = agentPaths.find((pathname) =>
    referencedStores.has(resolveIdentityPathViaExistingAncestorSync(pathname)),
  );
  if (referencedFormerStore) {
    throw new DatabasePortReservedIncognitoKeysError(referencedFormerStore);
  }
  if (params.includeAgents || sharedKeys.size > 0) {
    for (const pathname of agentPaths) {
      using db = openSqliteReadOnlyDatabase(pathname);
      const keys = listReservedIncognitoKeys(db);
      if (keys.length === 0) {
        continue;
      }
      agentKeysPending = true;
      if (params.isFormerDirectoryDatabase(pathname)) {
        for (const key of listStoredIncognitoKeys(db)) {
          formerSessions.set(key, pathname);
        }
      }
    }
  }
  for (const [key, pathname] of formerSessions) {
    if (params.includeAgents || sharedKeys.has(key)) {
      throw new DatabasePortReservedIncognitoKeysError(pathname);
    }
  }
  if (pending || sharedKeys.size > 0 || (params.includeAgents && agentKeysPending)) {
    throw new DatabasePortReservedIncognitoKeysError();
  }
}

export function inspectDatabasePortSources(
  ctx: Context,
  config: OpenClawConfig,
  from: DatabaseEngineId,
  to: DatabaseEngineId,
) {
  return withArtifactPreservingStateReads(
    async () => {
      const context = { stateDir: ctx.stateDir, config, env: ctx.env };
      const plugins = resolvePluginMetadataSnapshot(context);
      const families = await Promise.all(
        databasePortProviders.map(async (provider) => ({
          id: provider.id,
          roots: await provider.resolveRoots({ ...context, plugins }),
        })),
      );
      const roots = families.flatMap((family) => family.roots);
      privatePaths(ctx, roots);
      const all = await discoverBackupDatabasePaths(context);
      const owner = (file: string) =>
        families.find((family) =>
          family.roots.some((root) => file === root || file.startsWith(`${root}${path.sep}`)),
        )?.id;
      if (
        from === "sqlite" &&
        to === "postgres" &&
        (!ctx.family || ctx.family === "state" || ctx.family === "agent")
      ) {
        assertDatabasePortReservedIncognitoKeysRepaired({
          paths: all,
          includeAgents: !ctx.family || ctx.family === "agent",
          isFormerDirectoryDatabase: createFormerDirectoryDatabaseMatcher(ctx.env, config),
        });
      }
      return { all, owner };
    },
    { agentDatabases: true },
  );
}

export async function assertDatabasePortPluginMigrationsComplete(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  to: DatabaseEngineId;
  family?: DatabasePortFamily;
}): Promise<void> {
  const target = {
    ...params.config,
    database: { ...params.config.database, engine: params.to },
  };
  const families = new Set(
    listDatabaseEngineStores()
      .filter(
        (store) =>
          store.postgres &&
          selectDatabaseEngine(store, params.config) === "sqlite" &&
          (params.family
            ? store.id === params.family && params.to === "postgres"
            : selectDatabaseEngine(store, target) === "postgres"),
      )
      .map((store) => store.id),
  );
  if (families.size === 0) {
    return;
  }
  await withArtifactPreservingStateReads(
    async () => {
      let entries: PluginDoctorStateMigrationEntry[];
      const unavailable: string[] = [];
      try {
        entries = await readPluginDoctorContracts({
          surface: "stateMigrations",
          ...params,
          includeDisabled: true,
          onUnavailablePlugin: (pluginId, reason) => {
            unavailable.push(
              `Could not load the Doctor migration contract for plugin "${pluginId}": ${reason}`,
            );
          },
        });
      } catch (error) {
        const detail =
          error instanceof PluginDoctorStateMigrationDeclarationError ? ` ${error.message}` : "";
        throw new DatabasePortError(
          `Database port could not inspect registered plugin migrations.${detail} Run openclaw doctor --fix first, then retry port.`,
        );
      }
      if (unavailable.length > 0) {
        throw new DatabasePortError(
          `Database port could not inspect registered plugin migrations.\n${unavailable.join("\n")}\nFix or remove each named plugin, then retry the port.`,
        );
      }
      const pending: string[] = [];
      for (const entry of entries) {
        const source = entry.migration.sqliteOnly;
        if (!source || !families.has(source.family)) {
          continue;
        }
        const name = `${entry.pluginId}/${entry.migration.id} (${entry.migration.label})`;
        try {
          const detected = await entry.migration.detectLegacyState(
            createPluginDoctorStateMigrationInput(
              { ...params, oauthDir: resolveOAuthDir(params.env, params.stateDir) },
              entry,
            ),
          );
          if (detected !== null) {
            pending.push(name);
          }
        } catch {
          throw new DatabasePortError(
            `Database port could not inspect SQLite migration ${name}. Run openclaw doctor --fix first, then retry port.`,
          );
        }
      }
      if (pending.length > 0) {
        throw new DatabasePortError(
          `Database port requires pending SQLite migrations: ${pending.join(", ")}. Run openclaw doctor --fix first, then retry port. If a named plugin is disabled, enable it for repair.`,
        );
      }
    },
    { agentDatabases: true },
  );
}
