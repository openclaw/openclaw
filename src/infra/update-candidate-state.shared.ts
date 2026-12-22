import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { listGatewayOwnedAgentIds } from "../agents/agent-roster.js";
import type { OpenClawConfigWithLegacyRoster } from "../config/legacy.roster.js";
import {
  INSTALLED_PLUGIN_INDEX_STATE_KEY,
  readPluginMetadataStateRowsInDatabase,
  type PluginMetadataStateRow,
} from "../plugins/plugin-metadata-state.kernel.js";
import { tableExists, tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { readStateSchemaContentVersion } from "../state/openclaw-state-db-schema-version.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import {
  resolveOpenClawRegisteredAgentDatabasePath,
  resolveOpenClawStateDirForDatabasePath,
} from "../state/openclaw-state-db.paths.js";
import { ignoreMissingPath } from "./errno.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import type { EngineConnection } from "./sql-connection.js";
import { SCHEMA_DISCOVERY_OWNERSHIP_FILENAME } from "./sqlite-snapshot-retirement.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";
import {
  StateDatabaseDiscoverySchema,
  queueStateDatabaseSpelling,
  recoveryOwner,
  resolveUpdateCandidateStateIdentity,
  type StateDatabaseDiscovery,
} from "./update-candidate-paths.js";
import type { UpdateCandidateBundledSource } from "./update-candidate-plugins.js";
import type { UpdateStateInspectionProgress } from "./update-candidate-state.diagnostics.js";

const StateSchemaDiscoveryOwnershipSchema = z.record(
  z.string(),
  StateDatabaseDiscoverySchema.pick({ owners: true, registeredPaths: true }),
);

/** Released 2026.9.x drivers strip ownership from the plan but reuse this private directory. */
export async function writeUpdateStateSchemaOwnership(
  stagingRoot: string | undefined,
  files: Iterable<readonly [string, StateDatabaseDiscovery]>,
): Promise<void> {
  if (!stagingRoot) {
    return;
  }
  const ownership = Object.fromEntries(
    [...files]
      .filter(([, discovery]) => discovery.owners?.length || discovery.registeredPaths?.length)
      .map(([identity, { owners, registeredPaths }]) => [identity, { owners, registeredPaths }]),
  );
  await fs
    .writeFile(
      path.join(stagingRoot, SCHEMA_DISCOVERY_OWNERSHIP_FILENAME),
      JSON.stringify(ownership),
      { mode: 0o600 },
    )
    .catch(ignoreMissingPath);
}

export async function rehydrateUpdateStateSchemaOwnership<
  T extends { files: ReadonlyArray<readonly [string, StateDatabaseDiscovery]> },
>(input: { stateDir: string; stagingRoot?: string }, plan: T): Promise<T> {
  const { stagingRoot } = input;
  const record = stagingRoot
    ? await fs
        .readFile(path.join(stagingRoot, SCHEMA_DISCOVERY_OWNERSHIP_FILENAME), "utf8")
        .catch(ignoreMissingPath)
    : undefined;
  const ownership = record ? StateSchemaDiscoveryOwnershipSchema.parse(JSON.parse(record)) : {};
  const sharedIdentity = resolveUpdateCandidateStateIdentity(
    input.stateDir,
    path.resolve(input.stateDir, "state", "openclaw.sqlite"),
  );
  return {
    ...plan,
    files: plan.files.map(([identity, discovery]): [string, StateDatabaseDiscovery] => {
      if (discovery.owners?.length || discovery.registeredPaths?.length) {
        return [identity, discovery];
      }
      if (ownership[identity]) {
        return [identity, { ...discovery, ...ownership[identity] }];
      }
      return [
        identity,
        identity === sharedIdentity ? { ...discovery, owners: [{ role: "global" }] } : discovery,
      ];
    }),
  };
}

export type StateInput = {
  stateDir: string;
  additionalPaths?: readonly string[];
  config: OpenClawConfigWithLegacyRoster;
  includeLocalStoreVersions?: boolean;
  includeClientCredentialStoreVersion?: boolean;
  env?: NodeJS.ProcessEnv;
  includeRetainedAgentPaths?: true;
  sourceBundledPlugins?: UpdateCandidateBundledSource;
};
type CandidateStateDatabase = Pick<
  DB,
  "agent_databases" | "agent_database_leases" | "state_leases"
>;
export function configuredRecoveryAgents(config: StateInput["config"]) {
  return new Set([
    "main",
    ...listGatewayOwnedAgentIds(config),
    ...Object.keys(config.agents?.entries ?? {}),
    ...(config.agents?.list ?? []).map((agent) => agent.id),
  ]);
}

export function collectRegisteredPaths(
  db: EngineConnection,
  shared: string,
  files: Map<string, StateDatabaseDiscovery>,
  config: StateInput["config"],
) {
  // Raw registries can predate agent IDs; keep their paths without inventing ownership.
  const rows = tableExists(db, "agent_databases")
    ? executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<CandidateStateDatabase>(db)
          .selectFrom("agent_databases")
          .select("path")
          .select((eb) =>
            tableHasColumn(db, "agent_databases", "agent_id")
              ? eb.ref("agent_id").as("agent_id")
              : eb.val(null).as("agent_id"),
          )
          .orderBy("path"),
      ).rows
    : [];
  const stateDir = resolveOpenClawStateDirForDatabasePath(shared);
  const configured = configuredRecoveryAgents(config);
  // Only unregistered default folders can be inferred. Remember first valid registration
  // across aliases so a second authoritative owner remains a conflict.
  const inferred = new Set<string>();
  for (const [identity, discovery] of files) {
    const owner = discovery.owners?.[0];
    if (
      owner?.role === "agent" &&
      discovery.owners?.length === 1 &&
      !discovery.registeredPaths?.length &&
      !configured.has(owner.agentId) &&
      identity ===
        resolveUpdateCandidateStateIdentity(
          stateDir,
          path.resolve(stateDir, "agents", owner.agentId, "agent", "openclaw-agent.sqlite"),
        )
    ) {
      inferred.add(identity);
    }
  }
  return rows.map(({ path: stored, agent_id: agentId }) => {
    const source = resolveOpenClawRegisteredAgentDatabasePath(shared, stored);
    const identity = resolveUpdateCandidateStateIdentity(stateDir, source);
    let owner =
      typeof agentId === "string" && agentId.length > 0
        ? { role: "agent" as const, agentId }
        : undefined;
    const discovery = files.get(identity);
    if (owner && discovery && inferred.has(identity)) {
      if (recoveryOwner(owner).length) {
        delete discovery.owners;
        inferred.delete(identity);
      } else {
        owner = undefined;
      }
    }
    // Discover registrations from the exact private generation being inspected.
    // Spellings dedupe on one projection identity per database, but every raw
    // alias stays queued: released workers reported them all, and released
    // rollback baselines compare exact paths against the versions response.
    queueStateDatabaseSpelling(files, stateDir, source, owner, stored);
    return { stored, source, agentId };
  });
}

export async function withStateDatabaseSnapshot<T>(
  file: string,
  read: (location: string) => T | Promise<T>,
  stagingRoot?: string,
  onProgress?: (progress: UpdateStateInspectionProgress) => void,
  preserveSourceArtifacts = false,
): Promise<T> {
  const { createUpdateStateSnapshotReporter } =
    await import("./update-candidate-state.diagnostics.js");
  const { prepareSqliteReadOnlyLocationInProcess, prepareSqliteReadOnlyLocationSyncInProcess } =
    await import("./sqlite-readonly-location.js");
  const { withPreparedSqliteSnapshot } = await import("./sqlite-readonly-location-cleanup.js");
  const progress = createUpdateStateSnapshotReporter(file, "shared database snapshot", onProgress);
  const snapshot = preserveSourceArtifacts
    ? prepareSqliteReadOnlyLocationSyncInProcess(file, stagingRoot)
    : await prepareSqliteReadOnlyLocationInProcess(
        file,
        stagingRoot,
        undefined,
        progress.onProgress,
      );
  // Temporary cleanup cannot replace a candidate result or its original read failure.
  return withPreparedSqliteSnapshot(
    snapshot,
    async (location) => {
      progress.complete((await fs.stat(location)).size);
      return read(location);
    },
    { cleanupFailure: "warn" },
  );
}

export function readUpdatePluginMetadata(db: EngineConnection): PluginMetadataStateRow[] {
  return readPluginMetadataStateRowsInDatabase(db, [
    "plugins.bundledDiscovery",
    INSTALLED_PLUGIN_INDEX_STATE_KEY,
  ]);
}

export async function readSharedDatabaseVersion(
  location: string,
  shared: string,
  files: Map<string, StateDatabaseDiscovery>,
  input: StateInput,
) {
  const db = openNodeSqliteDatabase(location, { readOnly: true });
  try {
    const registered = collectRegisteredPaths(db, shared, files, input.config);
    await collectSupplementalStateDatabasePaths(
      input,
      files,
      input.additionalPaths === undefined ? readUpdatePluginMetadata(db) : [],
    );
    let held: string[] = [];
    if (input.includeRetainedAgentPaths) {
      const { readUpdateHeldAgentPaths } = await import("./update-candidate-state.retained.js");
      held = readUpdateHeldAgentPaths(db, shared, files.values(), registered, input);
    }
    return {
      userVersion: readSqliteUserVersion(db),
      contentVersion: readStateSchemaContentVersion(db),
      ...(held.length ? { retainedAgentPaths: held } : {}),
    };
  } finally {
    db.close();
  }
}

/** A fresh PostgreSQL anchor has header version zero; versioned SQLite needs no payload copy. */
export async function readUpdateStoreSchemaVersion(
  file: string,
  input: StateInput & { stagingRoot?: string; preserveSourceArtifacts?: boolean },
): Promise<{ userVersion: number }> {
  const { inspectSqliteSchemaHeaderInProcess } =
    await import("./sqlite-schema-header-inspection.js");
  const { userVersion } = await inspectSqliteSchemaHeaderInProcess(
    file,
    input.stagingRoot,
    undefined,
    input.preserveSourceArtifacts,
    { cleanupFailure: "warn" },
  );
  if (userVersion === 0) {
    const { readBackupEngine } = await import("./database-engine/physical-store.js");
    if (readBackupEngine(file).engine === "postgres") {
      const { readUpdatePostgresStoreVersion } =
        await import("./update-candidate-state.postgres.js");
      return { userVersion: await readUpdatePostgresStoreVersion(input, file) };
    }
  }
  return { userVersion };
}

export async function collectSupplementalStateDatabasePaths(
  input: StateInput,
  files: Map<string, StateDatabaseDiscovery>,
  metadata: readonly PluginMetadataStateRow[] = [],
) {
  const knownRealpaths = new Set(
    await Promise.all([...files.keys()].map((file) => fs.realpath(file).catch(ignoreMissingPath))),
  );
  // The caller owns registry reads, including legacy schemas.
  // Include declared retained plugin databases on either physical engine here.
  // Prepared lists, including [], already own discovery; workers must not reload its graph.
  // Shipped 9.37 drivers omit the list while holding maintenance custody in the
  // parent. Plugin facts come from the caller's existing shared inspection, not
  // an ordinary source reader or a second snapshot outside its cleanup/space budget.
  const additionalPaths =
    input.additionalPaths ??
    (await (
      await import("./update-candidate-state.plugin-discovery.js")
    ).discoverUpdateSupplementalDatabasePaths(input, metadata));
  for (const file of additionalPaths) {
    // Supplemental realpaths must not add aliases to the legacy versions inventory.
    // Registry discovery below still preserves every explicitly recorded spelling.
    if (files.has(resolveUpdateCandidateStateIdentity(input.stateDir, file))) {
      continue;
    }
    const realpath = await fs.realpath(file).catch(ignoreMissingPath);
    if (realpath === undefined || !knownRealpaths.has(realpath)) {
      queueStateDatabaseSpelling(files, input.stateDir, file);
      if (realpath !== undefined) {
        knownRealpaths.add(realpath);
      }
    }
  }
  return files;
}
