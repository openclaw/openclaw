import fs from "node:fs";
import path from "node:path";
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { listAgentIds } from "../agents/agent-roster.js";
import { resolveAgentRunCwd, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { resolveAgentAvatar } from "../agents/identity-avatar.js";
import { resolveMemorySearchSourceConfig } from "../agents/memory-search.js";
import { resolveStateDir } from "../config/paths.js";
import { isPrimarySessionTranscriptFileName } from "../config/sessions/artifacts.js";
import { createHeldFormerDatabaseMatcher } from "../config/sessions/held-former-database.js";
import { resolveConfiguredAgentDatabaseCandidatePaths } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  requireDirectorySync,
  syncDirectoryIfSupported,
  syncDirectorySync,
} from "../infra/directory-durability.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import { readJournalModeResult } from "../infra/sqlite-wal.js";
import { createRetainedAgentDatabaseMatcher } from "../state/agent-deletion-discovery.js";
import { AGENT_MEDIA_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import { readExistingAgentSchemaMeta } from "../state/openclaw-agent-db-metadata.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import {
  listOpenClawRegisteredAgentDatabases,
  unregisterOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import { assertExistingAgentSchemaOwner } from "../state/openclaw-agent-db-schema-read.js";
import { ensureOpenClawAgentDatabaseSchema } from "../state/openclaw-agent-db-schema.js";
import { isSameOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-schema-versions.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { resolveUserPath } from "../utils.js";

const DATABASE_NAME = "openclaw-agent.sqlite";
const MANIFEST_NAME = "archive.json";
const ARCHIVE_DIRECTORY = "database-archive";
const ARCHIVED_DIRECTORIES = ["agent", "sessions"] as const;

type FormerDatabase = { agentId: string; path: string };
type Manifest = {
  agentId: string;
  from: string;
  file?: string;
  state: "moving" | "archived";
};
type Candidate = FormerDatabase & { interrupted?: string; file?: string };

const formerName = (databasePath: string) =>
  path.basename(path.dirname(path.dirname(databasePath)));

const isFormerLayout = (env: NodeJS.ProcessEnv, databasePath: string) =>
  isSameOpenClawAgentDatabasePath(
    databasePath,
    path.join(resolveStateDir(env), "agents", formerName(databasePath), "agent", DATABASE_NAME),
  );

function listNames(directory: string): string[] {
  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
}

function listDirectories(directory: string): string[] {
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function readManifest(target: string): Manifest | undefined {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(target, MANIFEST_NAME), "utf8"),
    ) as Partial<Manifest> | null;
    return typeof manifest?.agentId === "string" && typeof manifest.from === "string"
      ? (manifest as Manifest)
      : undefined;
  } catch {
    return undefined;
  }
}

function listArchiveVersions(env: NodeJS.ProcessEnv): string[] {
  const agentsDir = path.join(resolveStateDir(env), "agents");
  return listDirectories(agentsDir).flatMap((directory) => {
    const root = path.join(agentsDir, directory, ARCHIVE_DIRECTORY);
    try {
      return fs.lstatSync(root).isSymbolicLink()
        ? []
        : listDirectories(root).map((version) => path.join(root, version));
    } catch {
      return [];
    }
  });
}

function findInterrupted(env: NodeJS.ProcessEnv): Candidate[] {
  return listArchiveVersions(env).flatMap((target) => {
    const manifest = readManifest(target);
    return manifest?.state === "moving"
      ? [
          {
            agentId: manifest.agentId,
            path: manifest.from,
            interrupted: target,
            file: manifest.file,
          },
        ]
      : [];
  });
}

const movedDatabase = (target: string) => path.join(target, "agent", DATABASE_NAME);

function findCandidates(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  warnings: string[] = [],
): Candidate[] {
  const agentIds = new Set(listAgentIds(cfg).map((id) => normalizeAgentId(id)));
  const isFormer = ({ agentId, path: databasePath }: FormerDatabase) => {
    const directory = normalizeAgentId(formerName(databasePath));
    return (
      agentIds.has(agentId) &&
      !agentIds.has(directory) &&
      directory !== agentId &&
      directory !== "main" &&
      isFormerLayout(env, databasePath)
    );
  };
  const registered = listOpenClawRegisteredAgentDatabases({
    env,
    includeIncompatibleSchemaVersions: true,
  });
  const candidates = new Map<string, Candidate>();
  for (const row of registered) {
    if (fs.existsSync(row.path) && isFormer(row)) {
      candidates.set(row.path, { agentId: row.agentId, path: row.path });
    }
  }
  for (const move of findInterrupted(env)) {
    try {
      if (isFormer(move)) {
        candidates.set(move.path, move);
      }
    } catch (error) {
      warnings.push(
        `Ignored the archive record in ${move.interrupted}: ${formatErrorMessage(error)}`,
      );
    }
  }
  return [...candidates.values()];
}

function collectStrings(value: unknown, strings: string[] = []): string[] {
  if (typeof value === "string") {
    strings.push(value);
  } else if (value && typeof value === "object") {
    for (const child of Object.values(value)) {
      collectStrings(child, strings);
    }
  }
  return strings;
}

function readMountPoints(): Set<string> {
  try {
    const mounts = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n");
    return new Set(mounts.map((line) => decodeMountInfoPath(line.split(" ")[4] ?? "")));
  } catch {
    return new Set();
  }
}

function findHolder(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  candidate: FormerDatabase,
): string | undefined {
  const agentRoot = path.dirname(path.dirname(candidate.path));
  const owned = ARCHIVED_DIRECTORIES.map((name) => path.join(agentRoot, name));
  const identity = (pathname: string) => resolveIdentityPathViaExistingAncestorSync(pathname);
  const uses = (pathname: string) =>
    owned.some(
      (root) => isPathInside(root, pathname) || isPathInside(identity(root), identity(pathname)),
    );

  const isLink = (pathname: string) =>
    fs.existsSync(pathname) && fs.lstatSync(pathname).isSymbolicLink();
  if ([agentRoot, ...owned, path.join(agentRoot, ARCHIVE_DIRECTORY)].some(isLink)) {
    return "its folder is a symbolic link";
  }
  const mountPoints = readMountPoints();
  if (
    owned.some(
      (directory) =>
        fs.existsSync(directory) &&
        (fs.statSync(directory).dev !== fs.statSync(agentRoot).dev ||
          mountPoints.has(fs.realpathSync(directory))),
    )
  ) {
    return "part of its folder is on another filesystem or is a mount point";
  }
  if (isLink(candidate.path)) {
    return "the database file is a symbolic link";
  }
  if (fs.existsSync(candidate.path) && fs.statSync(candidate.path).nlink > 1) {
    return "the database file is hard linked";
  }
  for (const row of listOpenClawRegisteredAgentDatabases({
    env,
    includeIncompatibleSchemaVersions: true,
  })) {
    if (isSameOpenClawAgentDatabasePath(row.path, candidate.path)) {
      if (row.agentId !== candidate.agentId) {
        return `agent ${row.agentId} also registered this database`;
      }
    } else if (uses(row.path)) {
      return `the registered database ${row.path} is in the same folder`;
    }
  }
  const stateDir = resolveStateDir(env);
  const agentIds = listAgentIds(cfg);
  const workspaces = agentIds.map((agentId) => resolveAgentWorkspaceDir(cfg, agentId, env));
  const configured = [
    ...resolveConfiguredAgentDatabaseCandidatePaths(cfg, { env }),
    ...workspaces,
    ...agentIds.flatMap((agentId) => resolveAgentRunCwd(cfg, agentId) ?? []),
    ...agentIds.flatMap((agentId) => {
      const avatar = resolveAgentAvatar(cfg, agentId);
      return avatar.kind === "local" ? [avatar.filePath] : [];
    }),
    ...collectStrings(cfg)
      .filter((value) => value.startsWith("~") || value.includes("/") || value.includes(path.sep))
      .flatMap((value) =>
        value.includes("{agentId}")
          ? agentIds.map((agentId) => value.replaceAll("{agentId}", agentId))
          : [value],
      )
      .flatMap((value) =>
        value.startsWith("~")
          ? [resolveUserPath(value, env)]
          : [stateDir, process.cwd(), ...workspaces].map((base) => path.resolve(base, value)),
      ),
  ];
  const agentsDir = identity(path.join(stateDir, "agents"));
  const enclosing = workspaces.find((workspace) => {
    const resolved = identity(workspace);
    return isPathInside(agentsDir, resolved) && isPathInside(resolved, identity(agentRoot));
  });
  if (enclosing) {
    return `the workspace ${enclosing} contains it`;
  }
  const indexed = agentIds
    .flatMap((agentId) => {
      const workspace = resolveAgentWorkspaceDir(cfg, agentId, env);
      return resolveMemorySearchSourceConfig(cfg, agentId).extraPaths.map((entry) => {
        const value = typeof entry === "string" ? entry : entry.path;
        return value.startsWith("~") ? resolveUserPath(value, env) : path.resolve(workspace, value);
      });
    })
    .find((root) => owned.some((directory) => isPathInside(identity(root), identity(directory))));
  if (indexed) {
    return `memory search indexes ${indexed}`;
  }
  const setting = configured.find(uses);
  if (setting) {
    return `a setting uses ${setting}`;
  }
  const variable = ["OPENCLAW_AGENT_DIR", "PI_CODING_AGENT_DIR"].find((name) => {
    const value = env[name]?.trim();
    return value ? uses(resolveUserPath(value, env)) : false;
  });
  if (variable) {
    return `the environment variable ${variable} uses it`;
  }
  const retained = createRetainedAgentDatabaseMatcher(env, () => []);
  if (retained(candidate.path, candidate.agentId) !== undefined) {
    return "it belongs to a deleted agent";
  }
  return undefined;
}

function selectDatabase(candidate: Candidate): string | undefined {
  return [candidate.path]
    .concat(candidate.interrupted ? movedDatabase(candidate.interrupted) : [])
    .find((pathname) => fs.existsSync(pathname));
}

function findOwnerProblem(candidate: Candidate, env: NodeJS.ProcessEnv): string | undefined {
  const database = selectDatabase(candidate);
  if (!database) {
    return undefined;
  }
  try {
    const schema = readSchema(database);
    if (schema.version > 0 && schema.version < OPENCLAW_AGENT_SCHEMA_VERSION) {
      if (!schema.agentId) {
        return "its owner could not be read";
      }
      if (schema.agentId !== candidate.agentId) {
        return `it belongs to agent ${schema.agentId}, not ${candidate.agentId}`;
      }
      assertExistingAgentSchemaOwner(schema.meta, candidate.agentId, database);
    } else {
      const read = withOpenClawAgentDatabaseReadOnly(({ db }) => readExistingAgentSchemaMeta(db), {
        agentId: candidate.agentId,
        path: database,
        env,
      });
      if (!read.found || !read.value?.agentId) {
        return "its owner could not be read";
      }
    }
    if (!candidate.interrupted) {
      return undefined;
    }
    if (fileIdentity(database) === candidate.file) {
      return undefined;
    }
    const record = path.join(candidate.interrupted, MANIFEST_NAME);
    return database === candidate.path && !fs.existsSync(movedDatabase(candidate.interrupted))
      ? `it is not the database recorded in ${record}; delete that file to archive it`
      : `${database} does not match the move recorded in ${record}; keep that file and check the database at both places`;
  } catch (error) {
    return formatErrorMessage(error);
  }
}

function needsUpgrade(pathname: string): boolean {
  try {
    const { version, agentId } = readSchema(pathname);
    return (
      Boolean(agentId) &&
      version >= AGENT_MEDIA_SCHEMA_VERSION &&
      version < OPENCLAW_AGENT_SCHEMA_VERSION
    );
  } catch {
    return false;
  }
}

export function listArchivedFormerStoreTargets(env: NodeJS.ProcessEnv) {
  return listArchiveVersions(env).flatMap((target) => {
    const manifest = readManifest(target);
    return manifest?.state === "archived" && isFormerLayout(env, manifest.from)
      ? [
          {
            agentId: manifest.agentId,
            sqlitePath: manifest.from,
            storePath: path.join(
              path.dirname(path.dirname(manifest.from)),
              "sessions",
              "sessions.json",
            ),
          },
        ]
      : [];
  });
}

export function findFormerAgentDatabasePaths(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): string[] {
  return findCandidates(cfg, env)
    .filter((candidate) => !findHolder(cfg, env, candidate))
    .map((candidate) => selectDatabase(candidate) ?? candidate.path)
    .concat(findArchivedDatabases(env, []));
}

export function hasFormerAgentDatabaseWork(cfg: OpenClawConfig, env: NodeJS.ProcessEnv): boolean {
  if (
    !isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS) &&
    findArchivedDatabases(env, []).some(needsUpgrade)
  ) {
    return true;
  }
  return findCandidates(cfg, env).some(
    (candidate) =>
      (!candidate.interrupted ||
        fs.existsSync(candidate.path) ||
        fs.existsSync(movedDatabase(candidate.interrupted))) &&
      !findHolder(cfg, env, candidate) &&
      !findOwnerProblem(candidate, env),
  );
}

function checkpoint(databasePath: string): void {
  const database = openNodeSqliteDatabase(databasePath);
  try {
    if (
      readJournalModeResult(database.prepare("PRAGMA journal_mode = DELETE").get()) !== "delete"
    ) {
      throw new Error("the database is still in use");
    }
  } finally {
    database.close();
  }
}

function fileIdentity(pathname: string): string {
  return String(fs.statSync(pathname, { bigint: true }).ino);
}

function syncDirectoryNow(directory: string): void {
  requireDirectorySync(syncDirectorySync(directory), directory);
}

function moveDirectory(source: string, destination: string): void {
  if (fs.existsSync(source)) {
    if (fs.existsSync(destination)) {
      throw new Error(`both ${source} and ${destination} exist`);
    }
    fs.renameSync(source, destination);
  }
  if (fs.existsSync(destination)) {
    syncDirectoryNow(path.dirname(destination));
    syncDirectoryNow(path.dirname(source));
  }
}

function createArchiveVersion(candidate: FormerDatabase): string {
  const root = path.join(path.dirname(path.dirname(candidate.path)), ARCHIVE_DIRECTORY);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const version = Math.max(0, ...fs.readdirSync(root).map(Number).filter(Number.isInteger)) + 1;
  const target = path.join(root, String(version));
  fs.mkdirSync(target, { mode: 0o700 });
  return target;
}

async function writeManifest(target: string, manifest: Manifest): Promise<void> {
  await replaceFileAtomic({
    filePath: path.join(target, MANIFEST_NAME),
    content: `${JSON.stringify(manifest, null, 2)}\n`,
    mode: 0o600,
    syncTempFile: true,
    syncParentDir: true,
  });
}

function findArchivedDatabases(env: NodeJS.ProcessEnv, warnings: string[]): string[] {
  return listArchiveVersions(env).flatMap((target) => {
    const database = movedDatabase(target);
    try {
      return readManifest(target)?.state === "archived" &&
        fs.lstatSync(path.dirname(database)).isDirectory() &&
        fs.lstatSync(database).isFile()
        ? [database]
        : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        warnings.push(
          `Could not check archived database ${database}: ${formatErrorMessage(error)}`,
        );
      }
      return [];
    }
  });
}

function readSchema(pathname: string) {
  const database = openNodeSqliteDatabase(pathname, { readOnly: true });
  try {
    const meta = readExistingAgentSchemaMeta(database);
    return {
      version: Number(database.prepare("PRAGMA user_version").get()?.user_version),
      agentId: meta?.agentId,
      meta,
    };
  } finally {
    database.close();
  }
}

const UPGRADE_STAGING_PREFIX = ".openclaw-upgrade-";
const UPGRADE_STAGING_MARKER = "openclaw-doctor-staging";

function removeAbandonedUpgradeCopies(versionDirectory: string) {
  for (const entry of fs.readdirSync(versionDirectory, { withFileTypes: true })) {
    const staging = path.join(versionDirectory, entry.name);
    if (
      entry.isDirectory() &&
      entry.name.startsWith(UPGRADE_STAGING_PREFIX) &&
      fs.existsSync(path.join(staging, UPGRADE_STAGING_MARKER))
    ) {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
}

async function upgradeArchivedDatabase(
  pathname: string,
  env: NodeJS.ProcessEnv,
  onMigrationWarning: (warning: string) => void,
) {
  const { version, agentId } = readSchema(pathname);
  if (!agentId || version <= 0 || version >= OPENCLAW_AGENT_SCHEMA_VERSION) {
    return false;
  }
  if (version < AGENT_MEDIA_SCHEMA_VERSION) {
    throw new Error(
      `schema ${version} is older than ${AGENT_MEDIA_SCHEMA_VERSION} and needs a media migration that does not run on archives`,
    );
  }
  checkpoint(pathname);
  const versionDirectory = path.dirname(path.dirname(pathname));
  removeAbandonedUpgradeCopies(versionDirectory);
  const staging = fs.mkdtempSync(path.join(versionDirectory, UPGRADE_STAGING_PREFIX));
  const copy = path.join(staging, DATABASE_NAME);
  try {
    fs.writeFileSync(path.join(staging, UPGRADE_STAGING_MARKER), "", { mode: 0o600 });
    fs.copyFileSync(pathname, copy);
    await withAgentDatabaseMaintenanceLease({ env }, async () => {
      const database = openNodeSqliteDatabase(copy);
      try {
        ensureOpenClawAgentDatabaseSchema(database, {
          agentId,
          path: copy,
          env,
          register: false,
          integrityCheck: "full",
          onMigrationWarning,
        });
      } finally {
        database.close();
      }
    });
    checkpoint(copy);
    fs.renameSync(copy, pathname);
    return true;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function upgradeArchivedDatabases(env: NodeJS.ProcessEnv) {
  const changes: string[] = [];
  const warnings: string[] = [];
  if (isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS)) {
    return { changes, warnings };
  }
  for (const database of findArchivedDatabases(env, warnings)) {
    getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
    try {
      if (await upgradeArchivedDatabase(database, env, (warning) => warnings.push(warning))) {
        changes.push(`Upgraded archived agent database ${database} in place.`);
      }
    } catch (error) {
      warnings.push(
        `Could not upgrade archived database ${database}; it was left unchanged: ${formatErrorMessage(error)}`,
      );
    }
  }
  return { changes, warnings };
}

async function importSiblingSessionList(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  candidate: { agentId: string; path: string },
  warnings: string[],
) {
  const agentRoot = path.dirname(path.dirname(candidate.path));
  const storePath = path.join(agentRoot, "sessions", "sessions.json");
  if (!fs.existsSync(path.dirname(storePath)) || !fs.existsSync(candidate.path)) {
    return;
  }
  const { hasRetainedDoctorSessionSources, runDoctorSessionSqlite } =
    await import("./doctor-session-sqlite.js");
  const report = await runDoctorSessionSqlite({
    cfg,
    env,
    mode: "import",
    ownedTarget: {
      agentId: candidate.agentId,
      storePath,
      sqlitePath: candidate.path,
      filterRecords: true,
    },
  });
  let issues = report.targets.flatMap((target) => target.issues);
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (maintenance && hasRetainedDoctorSessionSources(report)) {
    // Plugin state still needs these originals; its own migration step settles them.
    const authority = { assertCurrent: () => maintenance.assertAdmission() };
    const { runPostSessionPluginDoctorStateRepairs } =
      await import("../infra/state-migrations.plugin-doctor.js");
    const { settleRetainedDoctorSessionSources } = await import("./doctor-session-sqlite.js");
    const repair = await runPostSessionPluginDoctorStateRepairs({
      config: cfg,
      env,
      maintenanceAuthority: authority,
      beforeCompletion: async (completedPluginIds, assertCurrent) => {
        await settleRetainedDoctorSessionSources(
          report,
          completedPluginIds,
          authority,
          assertCurrent,
        );
      },
    });
    warnings.push(...repair.warnings);
    issues = issues.filter((issue) => issue.code !== "plugin_migration_source_retained");
  }
  const unsettled = listNames(path.dirname(storePath)).some(
    (name) => name === path.basename(storePath) || isPrimarySessionTranscriptFileName(name),
  );
  if (unsettled) {
    const reasons = issues.map((issue) => issue.message).join(" ");
    throw new Error(
      `Could not import ${path.dirname(storePath)}: ${reasons} The folder was left in place; fix the cause and run openclaw doctor --fix again.`,
    );
  }
  for (const issue of issues) {
    warnings.push(
      `Not every chat in ${path.dirname(storePath)} was imported; the originals are archived: ${issue.message}`,
    );
  }
}

export async function archiveFormerAgentDatabases(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const changes: string[] = [];
  const warnings: string[] = [];
  const notices: string[] = [];
  const candidates = findCandidates(cfg, env, warnings);
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (!maintenance?.ownsSchemaMaintenance) {
    return { changes, warnings, notices };
  }
  if (isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS)) {
    const isHeld = createHeldFormerDatabaseMatcher(cfg, env);
    for (const candidate of candidates.filter((entry) => isHeld(entry.path))) {
      let holder: string | undefined;
      try {
        holder = findHolder(cfg, env, candidate);
      } catch (error) {
        holder = `it could not be checked: ${formatErrorMessage(error)}`;
      }
      warnings.push(
        `Former agent database ${candidate.path} belongs to agent ${candidate.agentId}; its chats are not shown. ${
          holder
            ? `It cannot be archived yet: ${holder}.`
            : 'Run "openclaw doctor --fix" to archive it.'
        }`,
      );
    }
    candidates.length = 0;
  }
  for (const candidate of candidates) {
    maintenance.assertAdmission();
    const agentRoot = path.dirname(path.dirname(candidate.path));
    try {
      const holder = findHolder(cfg, env, candidate) ?? findOwnerProblem(candidate, env);
      if (holder) {
        warnings.push(`Left former agent database ${candidate.path} in place: ${holder}.`);
        continue;
      }
      const archived = candidate.interrupted && movedDatabase(candidate.interrupted);
      if (archived && !fs.existsSync(candidate.path) && !fs.existsSync(archived)) {
        warnings.push(
          `Left former agent database ${candidate.path} registered: neither it nor ${archived} exists.`,
        );
        continue;
      }
      await importSiblingSessionList(cfg, env, candidate, warnings);
      if (fs.existsSync(candidate.path)) {
        await closeOpenClawAgentDatabaseByPathAsync(candidate.path);
        checkpoint(candidate.path);
      }
      const resumed = Boolean(archived && fs.existsSync(archived));
      const manifest = {
        agentId: candidate.agentId,
        from: candidate.path,
        file: resumed ? candidate.file : fileIdentity(candidate.path),
      };
      const target = candidate.interrupted ?? createArchiveVersion(candidate);
      if (!resumed) {
        await writeManifest(target, { ...manifest, state: "moving" });
        for (const directory of [target, path.dirname(target), agentRoot]) {
          requireDirectorySync(await syncDirectoryIfSupported(directory), directory);
        }
      }
      for (const name of ARCHIVED_DIRECTORIES) {
        moveDirectory(path.join(agentRoot, name), path.join(target, name));
      }
      unregisterOpenClawAgentDatabase({ agentId: candidate.agentId, path: candidate.path, env });
      await writeManifest(target, { ...manifest, state: "archived" });
      changes.push(`Archived former agent folder ${agentRoot} to ${target}.`);
      const archivedDatabase = movedDatabase(target);
      const holdsHistory =
        !fs.existsSync(archivedDatabase) || readSchema(archivedDatabase).version > 0;
      notices.push(
        `Chats of agent ${candidate.agentId} stored in ${candidate.path} are no longer shown: the database belongs to ${candidate.agentId} but was in the folder of agent ${path.basename(agentRoot)}, so Doctor archived it. ${
          holdsHistory
            ? `The files are kept in ${target}, including any authorization data; delete that folder if you do not need them.`
            : `Their history is not in this database file but in the configured database engine and stays there. The local files are kept in ${target}; keep them, or that history loses its owner.`
        }`,
      );
    } catch (error) {
      warnings.push(`Could not archive ${candidate.path}: ${formatErrorMessage(error)}`);
    }
  }
  const upgraded = await upgradeArchivedDatabases(env);
  changes.push(...upgraded.changes);
  warnings.push(...upgraded.warnings);
  return { changes, warnings, notices };
}
