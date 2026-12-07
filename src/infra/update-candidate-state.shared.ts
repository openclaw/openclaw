import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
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
import type { EngineConnection } from "./sql-connection.js";
import { readSourceSidecars } from "./sqlite-readonly-location.js";
import { SCHEMA_DISCOVERY_OWNERSHIP_FILENAME } from "./sqlite-snapshot-retirement.js";
import { openSqliteReadOnlyDatabase } from "./sqlite-snapshot-source.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";
import {
  StateDatabaseDiscoverySchema,
  queueStateDatabaseSpelling,
  resolveUpdateCandidateStateIdentity,
  type StateDatabaseDiscovery,
} from "./update-candidate-paths.js";
import type { UpdateCandidateBundledSource } from "./update-candidate-plugins.js";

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
export function collectRegisteredPaths(
  db: EngineConnection,
  shared: string,
  files: Map<string, StateDatabaseDiscovery>,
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
  return rows.map(({ path: stored, agent_id: agentId }) => {
    const source = resolveOpenClawRegisteredAgentDatabasePath(shared, stored);
    // Discover registrations from the same read transaction as the version metadata.
    // Spellings dedupe on one projection identity per database, but every raw
    // alias stays queued: released workers reported them all, and released
    // rollback baselines compare exact paths against the versions response.
    queueStateDatabaseSpelling(
      files,
      resolveOpenClawStateDirForDatabasePath(shared),
      source,
      typeof agentId === "string" && agentId.length > 0 ? { role: "agent", agentId } : undefined,
      stored,
    );
    return { stored, source, agentId };
  });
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
  // Retained-store discovery is post-activation only; ordinary inventory must not load its graph.
  const retained = input.includeRetainedAgentPaths
    ? await Promise.all([
        import("./update-candidate-state.retained.js"),
        import("../state/agent-deletion-journal.read.js"),
      ])
    : undefined;
  const readFacts = (file: string) => {
    using db = openSqliteReadOnlyDatabase(file);
    return runSqliteReadSnapshotSync(db, () => ({
      registered: collectRegisteredPaths(db, shared, files),
      metadata: input.additionalPaths === undefined ? readUpdatePluginMetadata(db) : [],
      userVersion: readSqliteUserVersion(db),
      contentVersion: readStateSchemaContentVersion(db),
      retained: retained
        ? {
            read: retained[0].readUpdateHeldAgentPaths,
            deletions: retained[1].readRetainedAgentDeletionsFromDatabase(db, shared),
          }
        : undefined,
    }));
  };
  // A hot rollback journal needs writable recovery, which a read-only open cannot do,
  // so only then read a private image.
  const facts = readSourceSidecars(location).journal
    ? await (async () => {
        const [{ prepareSqliteReadOnlyLocation }, { withPreparedSqliteSnapshot }] =
          await Promise.all([
            import("./sqlite-snapshot-source.js"),
            import("./sqlite-readonly-location-cleanup.js"),
          ]);
        const snapshot = await prepareSqliteReadOnlyLocation(location, {
          preserveSourceArtifacts: true,
          allowLiveOwner: true,
        });
        return withPreparedSqliteSnapshot(snapshot, readFacts, { cleanupFailure: "warn" });
      })()
    : readFacts(location);
  await collectSupplementalStateDatabasePaths(input, files, facts.metadata);
  const held =
    facts.retained?.read(
      facts.retained.deletions,
      shared,
      files.values(),
      facts.registered,
      input,
    ) ?? [];
  return {
    userVersion: facts.userVersion,
    contentVersion: facts.contentVersion,
    ...(held.length ? { retainedAgentPaths: held } : {}),
  };
}

/** A fresh PostgreSQL anchor has header version zero; versioned SQLite needs no payload copy. */
export async function readUpdateStoreSchemaVersion(
  file: string,
  input: StateInput & { stagingRoot?: string },
): Promise<{ userVersion: number }> {
  const { inspectSqliteSchemaHeaderInProcess } =
    await import("./sqlite-schema-header-inspection.js");
  const { userVersion } = await inspectSqliteSchemaHeaderInProcess(
    file,
    input.stagingRoot,
    undefined,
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
