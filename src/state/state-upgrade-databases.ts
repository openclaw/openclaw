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
} from "../agents/auth-profiles/shared-store-bootstrap.js";
import { resolveAgentSessionDirs } from "../agents/session-dirs.js";
import { listUnreferencedJsonlFiles } from "../commands/doctor-session-sqlite-discovery.js";
import { createConfigRuntimeEnv } from "../config/config-env-vars.js";
import { resolveOAuthDir, resolveStateDir } from "../config/paths.js";
import { createAgentDatabaseClaimantLookup } from "../config/sessions/agent-folder-ownership.js";
import {
  resolveConfiguredAgentDatabaseTargets,
  resolveConfiguredSessionStoreTargets,
  selectConfiguredAgentDatabaseOwner,
} from "../config/sessions/targets.js";
import { inspectWorkspaceMigrationSessions } from "../config/sessions/workspace-migration-inspection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { readEngineAnchorIdentity } from "../infra/database-engine/physical-store-inspection.js";
import { hasErrnoCode } from "../infra/errno.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { listLegacyPairingStoreFiles } from "../infra/pairing-files.js";
import { retainSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import {
  isSqliteCorruptionError,
  isSqliteNotADatabaseError,
} from "../infra/sqlite-error-diagnostics.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import {
  formatAgentDatabaseCorruptionRepairHint,
  formatAgentDatabaseOwnershipRepairHint,
} from "../infra/state-migrations.agent-owner-guidance.js";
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
import {
  readSharedAuthSourceRows,
  resolveSharedAuthMigrationSources,
} from "../infra/state-migrations.shared-auth-store.js";
import { detectLegacyTuiLastSessions } from "../infra/state-migrations.tui-last-session.js";
import { detectLegacyWebPush } from "../infra/state-migrations.web-push.js";
import { detectLegacyWorkspaceState } from "../infra/state-migrations.workspace-setup.js";
import { resolveLegacyInstalledPluginIndexStorePath } from "../plugins/installed-plugin-index-store-path.js";
import {
  readPluginMetadataStateRowsInDatabase,
  type PluginMetadataStateRow,
} from "../plugins/plugin-metadata-state.kernel.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { inspectPostgresUpgrade, preflightPostgresUpgrade } from "../snapshot/database-backup.js";
import {
  AgentDatabaseAdmissionError,
  classifyAgentDatabaseFailure,
  isAgentDatabaseCorruptionLatched,
  skipUnownedAgentDatabaseCorruption,
} from "./agent-database-admission.js";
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
  ownershipRefusal?: string;
};

export type StateUpgradeInventory = {
  targets: DatabaseTarget[];
  metadataRows: PluginMetadataStateRow[];
  registeredAgents: { agentId: string; path: string }[];
  legacySources?: boolean;
  stateAppVersion?: string;
  skipCorruptAgentStores?: boolean;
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
  { skipCorruptAgentStores = false }: { skipCorruptAgentStores?: boolean } = {},
): Promise<StateUpgradeInventory> {
  const targets: DatabaseTarget[] = [];
  let metadataRows: PluginMetadataStateRow[] = [];
  let stateAppVersion: string | undefined;
  let retainedAgentIds = new Set<string>();
  let registeredAgents: Array<{ agentId: string; path: string }> = [];
  const add = async (
    kind: DatabaseTarget["kind"],
    inputPath: string,
    agentId?: string,
    inferredFromFolder = false,
  ) => {
    const pathname = path.resolve(inputPath);
    if (
      targets.some((target) => target.path === pathname) ||
      (skipCorruptAgentStores && agentId && isAgentDatabaseCorruptionLatched(pathname))
    ) {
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
      return runSqliteReadSnapshotSync(db, () => ({
        anchor: readEngineAnchorIdentity(db, pathname),
        ...readVersion(db, kind),
        storedOwner: kind === "agent" ? readExistingAgentSchemaMeta(db)?.agentId : undefined,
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
      if (agentId && isSqliteCorruptionError(error)) {
        const owner = selectConfiguredAgentDatabaseOwner(
          resolveConfiguredAgentDatabaseTargets(config, {
            env,
            registeredDatabases: registeredAgents,
          }),
          pathname,
          agentId,
        );
        if (skipCorruptAgentStores) {
          if (owner) {
            classifyAgentDatabaseFailure(owner, pathname, error, { env });
          } else {
            skipUnownedAgentDatabaseCorruption(pathname, error, env);
          }
          return;
        }
        throw Object.assign(
          new Error(
            `Cannot inspect database ${pathname}. ${owner ? formatAgentDatabaseCorruptionRepairHint(owner, error) : "Run openclaw doctor with the current version before retrying the update."}`,
            { cause: error },
          ),
          { sourcePath: pathname },
        );
      }
      if (skipCorruptAgentStores && agentId) {
        const refused = classifyAgentDatabaseFailure(agentId, pathname, error, { env });
        if (refused instanceof AgentDatabaseAdmissionError) {
          return;
        }
        throw refused;
      }
      if (isSqliteNotADatabaseError(error) || isSqliteCorruptionError(error)) {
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
    let owner = agentId;
    let ownershipRefusal: string | undefined;
    if (kind === "agent" && image.storedOwner) {
      const storedOwner = normalizeAgentId(image.storedOwner);
      const isConflicting = (claimant: string) => claimant !== storedOwner;
      const claims = claimants.configured(pathname);
      const configured = claims.find(isConflicting);
      const registered = claimants.registered(pathname).find(isConflicting);
      const namedOwner = agentId ? normalizeAgentId(agentId) : storedOwner;
      const settledByConfig = namedOwner === storedOwner && claims.length > 0;
      const recorded =
        inferredFromFolder || namedOwner === storedOwner
          ? settledByConfig
            ? undefined
            : registered
          : namedOwner;
      const conflicting = configured ?? recorded;
      if (conflicting) {
        owner = conflicting;
        const repair = configured
          ? `In the config, let only agent ${storedOwner} use this folder (agentDir and session.store), or give agent ${conflicting} a different folder, then retry.`
          : formatAgentDatabaseOwnershipRepairHint(pathname);
        ownershipRefusal = `Refused agent ${conflicting}: database ${pathname} belongs to agent ${storedOwner}; requested agent ${conflicting}. The database was not changed. ${repair}`;
      } else if (inferredFromFolder) {
        owner = storedOwner;
      }
    }
    if (owner && retainedAgentIds.has(owner)) {
      return;
    }
    const target = { kind, agentId: owner, path: pathname, engine: anchor.engine };
    targets.push({
      ...target,
      version,
      minReader,
      ...(ownershipRefusal ? { ownershipRefusal } : {}),
    });
  };
  await add("state", path.join(stateDir, "state", "openclaw.sqlite"));
  const configuredAgents = resolveConfiguredAgentDatabaseTargets(config, {
    env,
    registeredDatabases: registeredAgents,
  });
  const claimants = createAgentDatabaseClaimantLookup(config, env, registeredAgents);
  let agents: string[] = [];
  try {
    agents = fs.readdirSync(path.join(stateDir, "agents"));
  } catch {}
  for (const agentId of agents) {
    if (retainedAgentIds.has(agentId)) {
      continue;
    }
    await add(
      "agent",
      path.join(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite"),
      agentId,
      true,
    );
  }
  for (const target of [...registeredAgents, ...configuredAgents]) {
    if (!retainedAgentIds.has(target.agentId)) {
      await add("agent", target.path, target.agentId);
    }
  }
  const inventory = {
    targets,
    metadataRows,
    stateAppVersion,
    registeredAgents,
    skipCorruptAgentStores,
  };
  if (!targets.some((target) => target.version === 0)) {
    return inventory;
  }

  const legacySources = await hasLegacyStateSources(stateDir, config, env, inventory);
  return {
    ...inventory,
    targets: legacySources ? targets : targets.filter((target) => target.version !== 0),
    legacySources,
  };
}

export async function hasLegacyStateSources(
  stateDir: string,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  { targets, registeredAgents, skipCorruptAgentStores }: StateUpgradeInventory,
): Promise<boolean> {
  using scanResources = new DisposableStack();
  const state = targets.find((target) => target.kind === "state" && target.engine === "postgres");
  if (state && getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance) {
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
      for (const { sourcePath, ownerId } of authSources) {
        if (hasPendingSharedAuthCleanup(env, sourcePath, { artifactPreservingReadOnly: true })) {
          hasLegacySource = true;
          break;
        }
        if (ownership.location !== "legacy-main") {
          continue;
        }
        const source = inspectSharedAuthLegacySourceFile(sourcePath);
        if (source.status === "present" && source.size > 0) {
          const rows = await readSharedAuthSourceRows(
            { sourcePath, ownerId },
            {
              config,
              env,
              skipCorruptAgentStores,
              artifactPreservingReadOnly: hasRollbackJournal(sourcePath),
            },
          ).catch((error: unknown) => {
            if (skipCorruptAgentStores && error instanceof AgentDatabaseAdmissionError) {
              return { store: null, state: null };
            }
            throw error;
          });
          if (rows?.store || rows?.state) {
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

export function databaseOwnershipRefusal(targets: readonly DatabaseTarget[]): string | undefined {
  return outdatedDatabases(targets).find((target) => target.ownershipRefusal)?.ownershipRefusal;
}

export function outdatedDatabases(targets: readonly DatabaseTarget[]): DatabaseTarget[] {
  return targets.filter((target) => target.version > 0 && target.version < expectedVersion(target));
}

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

export function stateUpgradeRefusal(
  { targets }: StateUpgradeInventory,
  stateDir: string,
): string | undefined {
  const protectedTargets = floorRaisingDatabases(targets);
  if (protectedTargets.length === 0) {
    return undefined;
  }
  for (const target of protectedTargets) {
    if (!isUpgradeRestorePath(stateDir, target.path)) {
      return `The release trial cannot restore database ${target.path} after raising its reader floor. Move it to a real directory inside ${stateDir}, at most four directories deep and outside git-install, npm, node_modules, tmp and logs. For an agent use agents/<agent-id>/agent/openclaw-agent.sqlite, without backup or companion suffixes, and update its registration/configuration. Replace symlinked or separately mounted directories with local directories before retrying openclaw update.`;
    }
  }
  return undefined;
}

export async function preflightStateUpgrade(
  env: NodeJS.ProcessEnv,
  config: OpenClawConfig,
): Promise<StateUpgradeInventory> {
  const stateDir = path.resolve(resolveStateDir(env));
  const inventory: StateUpgradeInventory = fs.existsSync(stateDir)
    ? await discoverDatabases(stateDir, config, env)
    : { targets: [], metadataRows: [], registeredAgents: [] };
  for (const target of inventory.targets) {
    const supported = expectedVersion(target);
    if (target.minReader > supported) {
      throw new Error(
        `${target.kind}-schema-newer: on-disk reader floor ${target.minReader} exceeds this build's ${supported}`,
      );
    }
  }
  const refusal =
    databaseOwnershipRefusal(inventory.targets) ?? stateUpgradeRefusal(inventory, stateDir);
  if (refusal) {
    throw new Error(refusal);
  }
  const protectedTargets = floorRaisingDatabases(inventory.targets);
  const postgres = protectedTargets.filter((target) => target.engine === "postgres");
  if (postgres.length > 0) {
    await preflightPostgresUpgrade(
      postgres.map((target) => target.path),
      config,
    );
  }
  return inventory;
}

export function isUpgradeRestorePath(stateDir: string, file: string): boolean {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return true;
  }
  const relative = path.relative(stateDir, file);
  const parts = relative.split(path.sep);
  const canonical = resolvePathViaExistingAncestorSync(file);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    parts.length <= 5 &&
    path.relative(fs.realpathSync(stateDir), canonical) === relative &&
    stat.dev === fs.statSync(stateDir).dev &&
    (process.platform !== "linux" ||
      !fs
        .readFileSync("/proc/self/mountinfo", "utf8")
        .split("\n")
        .some((line) => decodeMountInfoPath(line.split(" ")[4] ?? "") === canonical)) &&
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
