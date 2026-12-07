import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { listLegacyAuthProfileSources } from "../agents/auth-profiles/legacy-source-files.js";
import { inspectSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.native.js";
import {
  hasPendingSharedAuthCleanup,
  inspectSharedAuthLegacySourceFile,
  inspectSharedAuthLegacyRowsReadOnlyAsync,
} from "../agents/auth-profiles/shared-store-bootstrap.js";
import { resolveAgentSessionDirs } from "../agents/session-dirs.js";
import { listUnreferencedJsonlFiles } from "../commands/doctor-session-sqlite-discovery.js";
import { createConfigRuntimeEnv } from "../config/config-env-vars.js";
import { resolveOAuthDir, resolveStateDir } from "../config/paths.js";
import {
  resolveAllAgentSessionStoreCandidateTargetsSync,
  resolveConfiguredAgentDatabaseTargets,
  resolveConfiguredSessionStoreTargets,
} from "../config/sessions/targets.js";
import { inspectWorkspaceMigrationSessions } from "../config/sessions/workspace-migration-inspection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { readEngineAnchorIdentity } from "../infra/database-engine/physical-store-inspection.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { hasErrnoCode } from "../infra/errno.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { listLegacyPairingStoreFiles } from "../infra/pairing-files.js";
import { isPathInside, isPathStrictlyInside } from "../infra/path-guards.js";
import { retainSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { isSqliteNotADatabaseError } from "../infra/sqlite-error-diagnostics.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { detectLegacyApnsRegistrations } from "../infra/state-migrations.apns.js";
import { detectLegacyAuditLogs } from "../infra/state-migrations.audit-checkpoints.js";
import { detectLegacyChannelPairingState } from "../infra/state-migrations.channel-pairing.js";
import { detectLegacyCommitments } from "../infra/state-migrations.commitments.js";
import { detectLegacyDebugProxyCaptureSidecar } from "../infra/state-migrations.debug-proxy.js";
import { detectLegacyDeviceAuth } from "../infra/state-migrations.device-auth.js";
import {
  detectLegacyDeviceIdentity,
  hasLegacyDeviceIdentityPath,
} from "../infra/state-migrations.device-identity-repair.js";
import { detectLegacyExecApprovals } from "../infra/state-migrations.exec-approvals.js";
import { resolveLegacyStateMigrationOwner } from "../infra/state-migrations.legacy-owner.js";
import { inspectLegacyAgentDir } from "../infra/state-migrations.legacy-sessions.js";
import { detectLegacyManagedOutgoingImages } from "../infra/state-migrations.managed-outgoing-images.js";
import { detectLegacyMcpOAuthStores } from "../infra/state-migrations.mcp-oauth.js";
import { detectLegacyMeetingTranscripts } from "../infra/state-migrations.meeting-transcripts-detection.js";
import { detectLegacyNodeHostConfig } from "../infra/state-migrations.node-host.js";
import { resolveLegacyProfileMigrationExceptions } from "../infra/state-migrations.profile-scope.js";
import { detectLegacyRescuePending } from "../infra/state-migrations.rescue-pending.js";
import { listRetiredDeliveryQueueFiles } from "../infra/state-migrations.retired-delivery-files.js";
import {
  listExistingRetiredStateFiles,
  RetiredStateFormatError,
} from "../infra/state-migrations.retired-files.js";
import { listRetiredRuntimeStateFiles } from "../infra/state-migrations.retired-runtime-files.js";
import { resolveLegacyConfigHealthPath } from "../infra/state-migrations.runtime-state.js";
import { resolveSharedAuthMigrationSources } from "../infra/state-migrations.shared-auth-store.js";
import { detectLegacyTuiLastSessions } from "../infra/state-migrations.tui-last-session.js";
import { detectLegacyWebPush } from "../infra/state-migrations.web-push.js";
import { detectLegacyWorkspaceState } from "../infra/state-migrations.workspace-setup.js";
import { resolveLegacyInstalledPluginIndexStorePath } from "../plugins/installed-plugin-index-store-path.js";
import {
  readPluginMetadataStateRowsInDatabase,
  type PluginMetadataStateRow,
} from "../plugins/plugin-metadata-state.kernel.js";
import { inspectPostgresUpgrade, preflightPostgresUpgrade } from "../snapshot/database-backup.js";
import { readRetainedAgentDeletionIds } from "./agent-deletion-journal.snapshot.worker.js";
import {
  isArtifactPreservingStateRead,
  withArtifactPreservingStateReads,
} from "./artifact-preserving-state-reads.js";
import { readAgentDatabasePreflightTargets } from "./openclaw-agent-db-registry.read.js";
import { readExistingAgentSchemaMeta } from "./openclaw-agent-db-schema-read.js";
import { agentReaderFloor, OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import {
  readStateSchemaVersionMetadata,
  readStateSchemaMinReader,
} from "./openclaw-state-db-schema-version.js";
import { resolveOpenClawRegisteredAgentDatabasePath } from "./openclaw-state-db.paths.js";

export type DatabaseTarget = {
  kind: "state" | "agent";
  agentId?: string;
  path: string;
  version: number;
  minReader: number;
  engine: "sqlite" | "postgres";
};

export type StateUpgradeInventory = {
  targets: DatabaseTarget[];
  prospectiveTargets?: DatabaseTarget[];
  metadataRows: PluginMetadataStateRow[];
  registeredAgents: { agentId: string; path: string }[];
  legacySources?: boolean;
  stateAppVersion?: string;
};

function readVersion(
  db: DatabaseSync,
  kind: DatabaseTarget["kind"],
): { version: number; appVersion?: string } {
  const user = readSqliteUserVersion(db);
  if (kind !== "state") {
    return { version: user };
  }
  try {
    const row = readStateSchemaVersionMetadata(db);
    return {
      version: Math.max(user, Number(row?.value_json ?? 0) || 0),
      appVersion: row?.app_version ?? undefined,
    };
  } catch {
    return { version: user };
  }
}

function hasRollbackJournal(pathname: string): boolean {
  const physicalPath = fs.realpathSync.native(pathname);
  return (fs.statSync(`${physicalPath}-journal`, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

export async function discoverDatabases(
  stateDir: string,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  options?: StateUpgradeRecoveryOptions,
): Promise<StateUpgradeInventory> {
  const targets: DatabaseTarget[] = [];
  let metadataRows: PluginMetadataStateRow[] = [];
  let stateAppVersion: string | undefined;
  let retainedAgentIds = new Set<string>();
  let registeredAgents: Array<{ agentId: string; path: string }> = [];
  const add = async (kind: DatabaseTarget["kind"], inputPath: string, agentId?: string) => {
    const pathname = path.resolve(inputPath);
    if (targets.some((target) => target.path === pathname)) {
      return;
    }
    const stat = fs.statSync(pathname, { throwIfNoEntry: false });
    if (!stat || stat.size === 0) {
      if (
        ["-wal", "-journal"].some(
          (suffix) =>
            (fs.statSync(`${pathname}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0,
        )
      ) {
        throw new Error(
          `Database family ${pathname} is incomplete. Preserve its WAL/journal and restore the matching database backup before retrying the update.`,
        );
      }
      targets.push({ kind, agentId, path: pathname, version: 0, minReader: 0, engine: "sqlite" });
      return;
    }
    const inspect = (readable: string) => {
      using db = openNodeSqliteDatabase(readable, { readOnly: true });
      // One read snapshot: a serving Gateway may commit between these statements.
      return runSqliteReadSnapshotSync(db, () => ({
        anchor: readEngineAnchorIdentity(db, pathname),
        ...readVersion(db, kind),
        minReader:
          kind === "state"
            ? readStateSchemaMinReader(db)
            : (readExistingAgentSchemaMeta(db)?.minReader ?? readSqliteUserVersion(db)),
        state:
          kind === "state"
            ? {
                metadataRows: readPluginMetadataStateRowsInDatabase(db, [
                  "plugins.installedIndex",
                  "plugins.bundledDiscovery",
                ]),
                retainedIds: new Set(readRetainedAgentDeletionIds(db)),
                registered: readAgentDatabasePreflightTargets(db, pathname),
              }
            : undefined,
      }));
    };
    let image;
    try {
      if (isArtifactPreservingStateRead() || hasRollbackJournal(pathname)) {
        const prepared = await prepareSqliteReadOnlyLocation(pathname, {
          preserveSourceArtifacts: true,
        });
        try {
          image = inspect(prepared.location);
        } finally {
          await prepared.cleanupAsync();
        }
      } else {
        image = inspect(pathname);
      }
    } catch (error) {
      // SQLite checks the header on first read. A raw header probe here would close a
      // descriptor of a live database and release this process's POSIX locks on it.
      if (isSqliteNotADatabaseError(error)) {
        throw new Error(
          `Cannot inspect database ${pathname}. Run openclaw doctor with the current version before retrying the update.`,
          { cause: error },
        );
      }
      throw error;
    }
    if (image.state) {
      metadataRows = image.state.metadataRows;
      stateAppVersion = image.appVersion;
      retainedAgentIds = image.state.retainedIds;
      registeredAgents = image.state.registered;
    }
    const { anchor } = image;
    const physical =
      anchor.engine === "postgres" ? await inspectPostgresUpgrade(anchor, config) : undefined;
    if (physical && kind === "state") {
      stateAppVersion = physical.appVersion;
      retainedAgentIds = new Set(physical.retainedAgentIds);
      registeredAgents = physical.registeredAgentDatabases.map((entry) => ({
        ...entry,
        path: resolveOpenClawRegisteredAgentDatabasePath(pathname, entry.path),
      }));
    }
    const { version, minReader } = physical ?? image;
    targets.push({ kind, agentId, path: pathname, version, minReader, engine: anchor.engine });
  };
  await add("state", path.join(stateDir, "state", "openclaw.sqlite"));
  let agents: string[] = [];
  try {
    agents = fs.readdirSync(path.join(stateDir, "agents"));
  } catch {
    // No agents yet.
  }
  for (const agentId of agents) {
    if (retainedAgentIds.has(agentId)) {
      // Completed retention belongs to deletion, including during another store's upgrade.
      continue;
    }
    await add(
      "agent",
      path.join(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite"),
      agentId,
    );
  }
  const configuredAgents = resolveConfiguredAgentDatabaseTargets(config, {
    env,
    registeredDatabases: registeredAgents,
  });
  for (const target of [...registeredAgents, ...configuredAgents]) {
    if (!retainedAgentIds.has(target.agentId)) {
      await add("agent", target.path, target.agentId);
    }
  }
  if (options?.retireLegacyHeartbeat) {
    // Retirement can see agents and custom stores only the normalized roster selects.
    const { resolveTargetSqlitePath } =
      await import("../infra/session-sqlite-migration-readers.js");
    const retirementTargets = resolveAllAgentSessionStoreCandidateTargetsSync(
      options.heartbeatSourceConfig ?? config,
      { env, registeredDatabases: registeredAgents },
    );
    for (const target of retirementTargets) {
      if (retainedAgentIds.has(target.agentId)) {
        continue;
      }
      const pathname = resolveTargetSqlitePath(target, env);
      if (fs.existsSync(pathname)) {
        await add("agent", pathname, target.agentId);
      }
    }
  }
  const inventory = { targets, metadataRows, stateAppVersion, registeredAgents };
  const prospectiveTargets = targets.filter((target) => target.version === 0);
  if (prospectiveTargets.length === 0) {
    return inventory;
  }

  // Fresh catalogs belong to bootstrap, not schema rollback. Only retained
  // legacy sources can make an import create them during this upgrade. Use
  // source owners here: the full detector needs already-migrated agent readers.
  const legacySources = await hasLegacyStateSources(stateDir, config, env, inventory);
  return {
    ...inventory,
    targets: legacySources ? targets : targets.filter((target) => target.version !== 0),
    // Outside legacy imports, heartbeat can create shared state but only edits existing sessions.
    prospectiveTargets: legacySources
      ? prospectiveTargets
      : prospectiveTargets.filter(
          (target) => target.kind === "state" || fs.existsSync(target.path),
        ),
    legacySources,
  };
}

/** Inspect retained source facts without opening an agent for schema repair. */
export async function hasLegacyStateSources(
  stateDir: string,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  { targets, registeredAgents }: StateUpgradeInventory,
): Promise<boolean> {
  using scanResources = new DisposableStack();
  const state = targets.find((target) => target.kind === "state" && target.engine === "postgres");
  if (state && getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance) {
    // Short-lived readers share schema admission only for this stopped-owner scan.
    const admission = retainSqliteDatabaseAdmissionForPath(state.path);
    if (admission) {
      scanResources.defer(admission.release);
    }
  }
  const doctorSources = { stateDir, env, doctorOnlyStateMigrations: true };
  let hasLegacySource = await withArtifactPreservingStateReads(
    async () =>
      listExistingRetiredStateFiles([
        resolveLegacyInstalledPluginIndexStorePath({ stateDir }),
        resolveLegacyConfigHealthPath(stateDir),
        ...listRetiredRuntimeStateFiles(stateDir, env),
      ]).length > 0 ||
      listRetiredDeliveryQueueFiles(stateDir).length > 0 ||
      (await listLegacyPairingStoreFiles(stateDir)).length > 0 ||
      detectLegacyDebugProxyCaptureSidecar(stateDir, env).hasLegacy ||
      detectLegacyTuiLastSessions(doctorSources).hasLegacy ||
      detectLegacyApnsRegistrations(doctorSources).hasLegacy ||
      detectLegacyDeviceAuth(doctorSources).hasLegacy ||
      detectLegacyDeviceIdentity({ stateDir }).sources.some(hasLegacyDeviceIdentityPath) ||
      detectLegacyExecApprovals(doctorSources).hasLegacy ||
      detectLegacyMcpOAuthStores(doctorSources).hasLegacy ||
      detectLegacyManagedOutgoingImages(doctorSources).hasLegacy ||
      detectLegacyWebPush(doctorSources).hasLegacy ||
      detectLegacyNodeHostConfig(doctorSources).hasLegacy ||
      detectLegacyRescuePending(doctorSources).hasLegacy ||
      detectLegacyAuditLogs(doctorSources).hasLegacy ||
      (await detectLegacyCommitments(doctorSources)).hasLegacy ||
      (
        await detectLegacyMeetingTranscripts({
          ...doctorSources,
          artifactPreservingReadOnly: true,
        })
      ).hasLegacy ||
      (
        await detectLegacyWorkspaceState({
          ...doctorSources,
          cfg: config,
          inspectSessions: (scope) => inspectWorkspaceMigrationSessions(scope, registeredAgents),
        })
      ).hasLegacy ||
      detectLegacyChannelPairingState({
        sourceDir: resolveOAuthDir(createConfigRuntimeEnv(config, env), stateDir),
        configuredChannelIds: Object.keys(config.channels ?? {}),
        deferConfiguredAccountDiscovery: true,
      }).hasLegacy,
    { agentDatabases: true },
  ).catch((error: unknown) => {
    if (
      error instanceof RetiredStateFormatError &&
      (hasErrnoCode(error.cause, "EACCES") || hasErrnoCode(error.cause, "EPERM"))
    ) {
      // Startup's warning owner reports unreadable retired files without importing them.
      return false;
    }
    throw error;
  });

  if (!hasLegacySource) {
    const sessionStores = [
      ...resolveConfiguredSessionStoreTargets(config, env).map((target) => target.storePath),
      ...(await resolveAgentSessionDirs(stateDir)).map((dir) => path.join(dir, "sessions.json")),
    ];
    hasLegacySource = sessionStores.some(
      (storePath) =>
        listExistingRetiredStateFiles([storePath]).length > 0 ||
        listUnreferencedJsonlFiles(storePath, []).length > 0,
    );
  }
  if (!hasLegacySource) {
    const authSources = resolveSharedAuthMigrationSources(config, env);
    hasLegacySource =
      listLegacyAuthProfileSources({ env }).length > 0 ||
      [
        ...targets
          .filter((target) => target.kind === "agent")
          .map((target) => path.dirname(target.path)),
        ...authSources.map((source) => path.dirname(source.sourcePath)),
      ].some((agentDir) => listLegacyAuthProfileSources({ agentDir, env }).length > 0);
    if (!hasLegacySource) {
      const ownership = inspectSharedAuthStoreOwnership(env);
      for (const { sourcePath } of authSources) {
        if (hasPendingSharedAuthCleanup(env, sourcePath, { artifactPreservingReadOnly: true })) {
          hasLegacySource = true;
          break;
        }
        if (ownership.location !== "legacy-main") {
          continue;
        }
        const source = inspectSharedAuthLegacySourceFile(sourcePath);
        if (source.status === "present" && source.size > 0) {
          const rows = await inspectSharedAuthLegacyRowsReadOnlyAsync(sourcePath, {
            artifactPreservingReadOnly: hasRollbackJournal(sourcePath),
          });
          if (rows.store || rows.state) {
            hasLegacySource = true;
            break;
          }
        }
      }
    }
  }
  if (!hasLegacySource) {
    const { migrationTarget } = resolveLegacyStateMigrationOwner({
      cfg: config,
      locatorConfig: config,
      env,
      homedir: os.homedir,
    });
    const { standaloneAgent } = resolveLegacyProfileMigrationExceptions({
      env,
      configuredAgentDir: migrationTarget?.dir,
    });
    for (const source of new Set([
      path.join(stateDir, "agent"),
      ...(standaloneAgent ? [standaloneAgent] : []),
    ])) {
      if (
        migrationTarget?.dir &&
        resolvePathViaExistingAncestorSync(source) ===
          resolvePathViaExistingAncestorSync(migrationTarget.dir)
      ) {
        continue;
      }
      const inspection = await withArtifactPreservingStateReads(
        () => inspectLegacyAgentDir(source),
        { agentDatabases: true },
      );
      if (inspection.status === "failed") {
        throw new Error(inspection.warning);
      }
      if (inspection.status === "payload") {
        hasLegacySource = true;
        break;
      }
    }
  }
  return hasLegacySource;
}

export const expectedVersion = (target: Pick<DatabaseTarget, "kind">) =>
  target.kind === "state" ? OPENCLAW_STATE_SCHEMA_VERSION : OPENCLAW_AGENT_SCHEMA_VERSION;

/** Version zero is a fresh catalog; normal bootstrap owns it. */
export function outdatedDatabases(targets: readonly DatabaseTarget[]): DatabaseTarget[] {
  return targets.filter((target) => target.version > 0 && target.version < expectedVersion(target));
}

/** A raised reader floor needs a rollback image even when startup has no config repair. */
export function floorRaisingDatabases(targets: readonly DatabaseTarget[]): DatabaseTarget[] {
  return targets.filter((target) => {
    const supported = expectedVersion(target);
    const floor =
      target.kind === "agent"
        ? agentReaderFloor({ version: target.version, minReader: target.minReader }, supported)
        : supported;
    return target.version < supported && floor > target.minReader;
  });
}

export type StateUpgradeRecoveryOptions = {
  retireLegacyHeartbeat?: boolean;
  heartbeatSourceConfig?: OpenClawConfig;
};

/** Use the same recovery plan while the old Gateway serves and after exclusive handoff. */
export function planStateUpgradeRecovery(
  inventory: StateUpgradeInventory,
  stateDir: string,
  config: OpenClawConfig,
  options: StateUpgradeRecoveryOptions = {},
): { protectedTargets: DatabaseTarget[]; refusal?: string } {
  const floorTargets = floorRaisingDatabases(inventory.targets);
  for (const target of floorTargets) {
    if (!isUpgradeRestorePath(stateDir, target.path)) {
      return {
        protectedTargets: floorTargets,
        refusal: `The release trial cannot restore database ${target.path} after raising its reader floor. Move it to a real directory inside ${stateDir}, at most four directories deep and outside git-install, npm, node_modules, tmp and logs. For an agent use agents/<agent-id>/agent/openclaw-agent.sqlite, without backup or companion suffixes, and update its registration/configuration. Replace symlinked or separately mounted directories with local directories before retrying openclaw update.`,
      };
    }
  }
  if (!options.retireLegacyHeartbeat) {
    return { protectedTargets: floorTargets };
  }

  // Restoring legacy config also requires the shared automation state and agent
  // session state that Doctor can retire, even with no physical schema change.
  const protectedTargets = [
    ...new Map(
      [...inventory.targets, ...(inventory.prospectiveTargets ?? [])].map((target) => [
        target.path,
        target,
      ]),
    ).values(),
  ];
  const engines = resolveDatabaseFamilyEngines(config);
  for (const target of protectedTargets) {
    if (
      (target.version === 0 && engines[target.kind] === "postgres") ||
      !isUpgradeRestorePath(stateDir, target.path, { requireContainedAddition: true })
    ) {
      return {
        protectedTargets,
        refusal: `The release trial cannot recover database ${target.path} after retiring legacy heartbeat state. Stop the Gateway and run openclaw doctor --fix with a version that supports this migration before retrying the update. Nothing live was changed.`,
      };
    }
  }
  return { protectedTargets };
}

/** Candidate preparation runs this read-only check while the previous Gateway serves. */
export async function preflightStateUpgrade(
  env: NodeJS.ProcessEnv,
  config: OpenClawConfig,
  options?: StateUpgradeRecoveryOptions,
): Promise<StateUpgradeInventory> {
  const stateDir = path.resolve(resolveStateDir(env));
  const inventory: StateUpgradeInventory = fs.existsSync(stateDir)
    ? await discoverDatabases(stateDir, config, env, options)
    : { targets: [], metadataRows: [], registeredAgents: [] };
  for (const target of inventory.targets) {
    const supported = expectedVersion(target);
    if (target.minReader > supported) {
      throw new Error(
        `${target.kind}-schema-newer: on-disk reader floor ${target.minReader} exceeds this build's ${supported}`,
      );
    }
  }
  const { refusal, protectedTargets } = planStateUpgradeRecovery(
    inventory,
    stateDir,
    config,
    options,
  );
  if (refusal) {
    throw new Error(refusal);
  }
  const postgres = protectedTargets.filter((target) => target.engine === "postgres");
  if (postgres.length > 0) {
    await preflightPostgresUpgrade(
      postgres.map((target) => target.path),
      config,
    );
  }
  return inventory;
}

function readUpgradeLinuxMountPoints(): string[] {
  return fs
    .readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((line) => decodeMountInfoPath(line.split(" ")[4] ?? ""))
    .filter(Boolean);
}

function isUpgradeFileMount(file: string): boolean {
  return (
    process.platform === "linux" &&
    readUpgradeLinuxMountPoints().includes(resolvePathViaExistingAncestorSync(file))
  );
}

function crossesNestedUpgradeMount(stateDir: string, file: string): boolean {
  // The configured state root can be a mount. A descendant mount is a separate boundary.
  return (
    process.platform === "linux" &&
    readUpgradeLinuxMountPoints().some(
      (mount) => isPathStrictlyInside(stateDir, mount) && isPathInside(mount, file),
    )
  );
}

/** Paths whose build-named image the frozen launcher can discover and rename. */
export function isUpgradeRestorePath(
  stateDir: string,
  file: string,
  options?: { requireContainedAddition?: boolean },
): boolean {
  // Absent stores use the launcher's existing addition-removal receipt.
  let existing = file;
  let stat = fs.statSync(existing, { throwIfNoEntry: false });
  if (!stat && !options?.requireContainedAddition) {
    return true;
  }
  while (!stat) {
    if (fs.lstatSync(existing, { throwIfNoEntry: false })) {
      return false;
    }
    const parent = path.dirname(existing);
    if (parent === existing) {
      return false;
    }
    existing = parent;
    stat = fs.statSync(existing, { throwIfNoEntry: false });
  }
  const relative = path.relative(stateDir, file);
  const parts = relative.split(path.sep);
  const canonical = resolvePathViaExistingAncestorSync(file);
  const canonicalStateDir = fs.realpathSync(stateDir);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    parts.length <= 5 &&
    path.relative(canonicalStateDir, canonical) === relative &&
    stat.dev === fs.statSync(stateDir).dev &&
    !(options?.requireContainedAddition
      ? crossesNestedUpgradeMount(canonicalStateDir, canonical)
      : isUpgradeFileMount(existing)) &&
    !parts.some(
      (part, index) =>
        /\.pre-[^/]+$|\.pre-startup-migration-|\.scoped\.bak$|\.sqlite[^/]*\.bak$|^openclaw-media-persistence-recovery-|-(wal|shm|journal)$|\.seal$/u.test(
          part,
        ) ||
        (index < parts.length - 1 &&
          ["git-install", "npm", "node_modules", "tmp", "logs"].includes(part)),
    )
  );
}
