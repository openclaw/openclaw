import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isNotFoundPathError, isPathInside } from "@openclaw/fs-safe/path";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { listAgentIds, resolveAgentDir } from "../agents/agent-scope-config.js";
import { readExistingWorktreePaths } from "../agents/worktrees/registry-read.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import {
  createConfigIO,
  resolveConfigPath,
  resolveOAuthDir,
  resolveStateDir,
} from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildBackupArchivePath } from "../infra/backup-archive-path-policy.js";
import {
  resolveBackupConfigCapture,
  type BackupConfigCapture,
} from "../infra/backup-config-capture.js";
import type { ReportBackupProgress } from "../infra/backup-progress.js";
import { resolveAgentPortRoots } from "../infra/database-engine/agent-port.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import {
  getDatabaseEngineInput,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { formatErrorMessage } from "../infra/errors.js";
import { expandHomePrefix, resolveFilesystemPath } from "../infra/home-dir.js";
import { canonicalizeContainmentRoot } from "../infra/path-containment.js";
import { realpathOrResolve } from "../infra/path-existence.js";
import { assertNotUpdateCapturePath, isUpdateCapturePath } from "../infra/update-capture-paths.js";
import {
  resolveActivatedPluginBackupInventory,
  type ActivatedPluginBackupInventory,
} from "../plugins/manifest-backup-resources.js";
import type { RuntimeEnv } from "../runtime.js";
import { loadSingleSkillDirectory } from "../skills/loading/local-loader.js";
import {
  discoverSkillCandidates,
  isSymlinkPath,
  resolveSkillDiscoveryLimits,
  type ResolvedSkillDiscoveryLimits,
} from "../skills/loading/skill-root-discovery.js";
import { tryRealpath } from "../skills/loading/symlink-targets.js";
import { recordBackupRunOutcome } from "../state/backup-run-records.js";
import {
  executeExistingOpenClawStateRead,
  withOpenClawStateDatabaseReadSnapshot,
} from "../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { pathExists, resolveUserPath, shortenHomePath } from "../utils.js";
import {
  createBackupResourcePlan,
  type BackupAgentRoot,
  type BackupRegenerableKind,
} from "./backup-resource-inventory.js";
import { buildCleanupPlan } from "./cleanup-utils.js";
import { isDoctorMigrationBackupPath } from "./doctor-migration-backup-names.js";
import { resolveLegacyConfigSnapshotForBackup } from "./doctor/shared/automatic-config-repair.js";

export const BACKUP_MAX_DECOMPRESSION_RATIO = 1100;

async function recordBackupRunOutcomeWithOwner(
  params: Omit<Parameters<typeof recordBackupRunOutcome>[0], "env">,
): Promise<void> {
  const databasePath = resolveOpenClawStateSqlitePath();
  if (!existsSync(databasePath)) {
    return;
  }
  const outcome = {
    ...params,
    createdAt: params.createdAt ?? Date.now(),
    pushFailed: params.pushFailed === true ? true : undefined,
  };
  await runWithLocalStateOwner({
    method: "backup.recordOutcome",
    params: { outcome },
    target: "backup outcome ledger",
    recoveryCommand: "openclaw gateway call backup.status",
    assertTargetCurrent: () => {
      if (!existsSync(databasePath)) {
        throw new Error("The state database disappeared; the backup outcome was not recorded.");
      }
    },
    runLocal: ({ env, assertCurrent, signal }) =>
      recordBackupRunOutcome({ ...outcome, env }, { assertCurrent, signal }),
  });
}

export async function recordBackupOutcomeBestEffort(
  runtime: RuntimeEnv,
  params: Parameters<typeof recordBackupRunOutcomeWithOwner>[0],
): Promise<void> {
  try {
    assertNotUpdateCapturePath(resolveOpenClawStateSqlitePath(), resolveStateDir());
    await recordBackupRunOutcomeWithOwner(params);
  } catch (error) {
    const label = params.kind === "git" ? "Git backup" : "backup";
    runtime.error(
      terminalText`Warning: the ${label} outcome could not be recorded: ${formatErrorMessage(error)}`,
    );
  }
}

export function resolveRequiredBackupPath(
  value: string | undefined,
  label: "--repository" | "--target" | "<snapshot>" | "--scratch",
): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throwExpectedCliError(`Missing required ${label} value.`);
  }
  return resolveUserPath(trimmed);
}

export function resolveBackupArchivePath(
  value: string | undefined,
  label: "--output" | "<archive>" | "--target",
): string {
  if (!value?.trim()) {
    throwExpectedCliError(`Missing required ${label} value.`);
  }
  try {
    return resolveFilesystemPath(expandHomePrefix(value));
  } catch (error) {
    return throwExpectedCliError(
      terminalText`Could not resolve ${label}: ${formatErrorMessage(error)}`,
    );
  }
}

type BackupAssetKind = "state" | "config" | "credentials" | "workspace" | "agent" | "managed skill";
type BackupSkipReason = "covered" | "missing" | "regenerable" | "private" | "excluded";

export type BackupAsset = {
  kind: BackupAssetKind;
  sourcePath: string;
  displayPath: string;
  archivePath: string;
};

type SkippedBackupAsset = {
  kind: BackupAssetKind | BackupRegenerableKind | "migration backup";
  sourcePath: string;
  displayPath: string;
  reason: BackupSkipReason;
  coveredBy?: string;
};

type BackupAssetCandidate = {
  kind: BackupAssetKind;
  sourcePath: string;
  canonicalPath: string;
  exists: boolean;
};

const BACKUP_ASSET_PRIORITY = {
  state: 0,
  config: 1,
  credentials: 2,
  workspace: 3,
  agent: 4,
  "managed skill": 5,
} satisfies Record<BackupAssetKind, number>;

export function buildBackupArchiveRoot(nowMs = Date.now()): string {
  const offsetMinutes = -new Date(nowMs).getTimezoneOffset();
  const shifted = nowMs + offsetMinutes * 60_000;
  const local = new Date(shifted);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffsetMinutes = Math.abs(offsetMinutes);
  const offsetHours = String(Math.floor(absOffsetMinutes / 60)).padStart(2, "0");
  const offsetMins = String(absOffsetMinutes % 60).padStart(2, "0");
  const year = String(local.getUTCFullYear()).padStart(4, "0");
  const month = String(local.getUTCMonth() + 1).padStart(2, "0");
  const day = String(local.getUTCDate()).padStart(2, "0");
  const hours = String(local.getUTCHours()).padStart(2, "0");
  const minutes = String(local.getUTCMinutes()).padStart(2, "0");
  const seconds = String(local.getUTCSeconds()).padStart(2, "0");
  const millis = String(local.getUTCMilliseconds()).padStart(3, "0");
  return `${year}-${month}-${day}T${hours}-${minutes}-${seconds}.${millis}${sign}${offsetHours}-${offsetMins}-openclaw-backup`;
}

export function buildBackupArchiveBasename(nowMs = Date.now()): string {
  return `${buildBackupArchiveRoot(nowMs)}.tar.gz`;
}

async function resolveBackupTarget(sourcePath: string): Promise<string | Buffer | undefined> {
  const target = await fs.realpath(sourcePath, { encoding: "buffer" }).catch(() => undefined);
  return target && isUtf8(target) ? target.toString() : target;
}

async function resolveBackupSourcePath(sourcePath: string, stateDir: string): Promise<string> {
  const target = await resolveBackupTarget(sourcePath);
  if (Buffer.isBuffer(target) && !isUpdateCapturePath(sourcePath, stateDir)) {
    throw new Error(
      `Backup source ${shortenHomePath(sourcePath)} resolves to a path with invalid UTF-8. Rename the affected file or directory. Update any affected links and confirm this path still reaches the same data before retrying.`,
    );
  }
  return typeof target === "string" ? target : path.resolve(sourcePath);
}

async function resolveBackupPlanFromPaths(params: {
  stateDir: string;
  configPath: string;
  oauthDir: string;
  workspaceDirs?: string[];
  excludedWorktreeTemplateDirs?: string[];
  excludedMigrationBackupPaths?: string[];
  agentRoots?: readonly BackupAgentRoot[];
  pluginInventory?: ActivatedPluginBackupInventory;
  configCapture?: BackupConfigCapture;
  localCompanion?: boolean;
  includeWorkspace?: boolean;
  onlyConfig?: boolean;
  skillDiscoveryLimits?: ResolvedSkillDiscoveryLimits;
  nowMs?: number;
  onProgress?: ReportBackupProgress;
}) {
  const includeWorkspace = params.includeWorkspace ?? true;
  const onlyConfig = params.onlyConfig ?? false;
  const stateDir = params.stateDir;
  const configPath = params.configPath;
  for (const sourcePath of [
    configPath,
    ...(params.configCapture?.files ?? []).map((file) => file.canonicalPath),
  ]) {
    assertNotUpdateCapturePath(sourcePath, stateDir);
  }
  const oauthDir = params.oauthDir;
  const archiveRoot = buildBackupArchiveRoot(params.nowMs);
  const requestedWorkspaceDirs = params.workspaceDirs ?? [];
  const workspaceDirs = includeWorkspace ? requestedWorkspaceDirs : [];
  const excludedWorkspaceDirs = includeWorkspace ? [] : requestedWorkspaceDirs;
  const agentRoots = onlyConfig ? [] : (params.agentRoots ?? []);
  const canonicalStateDir = await canonicalizePathForContainment(stateDir);
  const configSourcePath = await resolveBackupSourcePath(configPath, stateDir);
  const oauthSourcePath = onlyConfig
    ? path.resolve(oauthDir)
    : await resolveBackupSourcePath(oauthDir, stateDir);
  const excludedRawPaths: Buffer[] = [];
  const resolveExclusions = async (paths: readonly string[] = []) => {
    const pairs = await Promise.all(
      paths.map(async (source) => {
        const resolved = path.resolve(source);
        const target = await resolveBackupTarget(resolved);
        if (target === resolved) {
          return [resolved];
        }
        const parent = await resolveBackupTarget(path.dirname(resolved));
        const entries = [resolved];
        if (typeof parent === "string") {
          entries.push(path.join(parent, path.basename(resolved)));
        }
        if (Buffer.isBuffer(target)) {
          excludedRawPaths.push(target);
        } else if (target) {
          entries.push(target);
        }
        return entries;
      }),
    );
    return pairs.flat();
  };
  const resources = await createBackupResourcePlan({
    stateDir: canonicalStateDir,
    configPaths: [
      configPath,
      configSourcePath,
      ...(params.configCapture?.files ?? []).map((file) => file.canonicalPath),
    ],
    oauthDirs: [oauthDir, oauthSourcePath],
    workspaceDirs: await Promise.all(
      workspaceDirs.map((workspaceDir) => canonicalizePathForContainment(workspaceDir)),
    ),
    excludedWorkspaceDirs: (await resolveExclusions(excludedWorkspaceDirs)).filter(
      (dir) => dir !== canonicalStateDir && !isPathInside(dir, canonicalStateDir),
    ),
    excludedWorktreeTemplateDirs: await resolveExclusions(params.excludedWorktreeTemplateDirs),
    excludedMigrationBackupPaths: await resolveExclusions(params.excludedMigrationBackupPaths),
    excludedRawPaths,
    agentRoots,
    pluginResources: params.pluginInventory?.resources ?? [],
    pluginRoots: params.pluginInventory?.pluginRoots ?? [],
    localCompanion: params.localCompanion,
    onlyConfig,
    onProgress: params.onProgress,
  });

  if (onlyConfig) {
    const resolvedConfigPath = path.resolve(configPath);
    const exists = await pathExists(resolvedConfigPath);
    const sourcePath = exists ? configSourcePath : resolvedConfigPath;
    const asset = { kind: "config" as const, sourcePath, displayPath: shortenHomePath(sourcePath) };
    return {
      stateDir,
      configPath,
      oauthDir,
      workspaceDirs: [],
      resources,
      included: exists
        ? [{ ...asset, archivePath: buildBackupArchivePath(archiveRoot, sourcePath) }]
        : [],
      skipped: exists ? [] : [{ ...asset, reason: "missing" as const }],
    };
  }

  const isOwnedPathCoveredBy = (sourcePath: string, sourceRoot: string): boolean => {
    let ancestor = sourcePath;
    while (isPathInside(sourceRoot, ancestor)) {
      if (resources.isVolatile(ancestor)) {
        return false;
      }
      if (ancestor === sourceRoot) {
        return true;
      }
      ancestor = path.dirname(ancestor);
    }
    return false;
  };
  const rawCandidates: Array<Pick<BackupAssetCandidate, "kind" | "sourcePath">> = [
    { kind: "state", sourcePath: path.resolve(stateDir) },
    ...(isOwnedPathCoveredBy(configSourcePath, canonicalStateDir)
      ? []
      : [{ kind: "config" as const, sourcePath: path.resolve(configPath) }]),
    ...(isOwnedPathCoveredBy(oauthSourcePath, canonicalStateDir)
      ? []
      : [{ kind: "credentials" as const, sourcePath: path.resolve(oauthDir) }]),
    ...(params.configCapture?.files ?? [])
      .filter((file) => file.canonicalPath !== configSourcePath)
      .map((file) => ({
        kind: "config" as const,
        sourcePath: file.canonicalPath,
      })),
    ...workspaceDirs.map((workspaceDir) => ({
      kind: "workspace" as const,
      sourcePath: path.resolve(workspaceDir),
    })),
    ...agentRoots.map((root) => ({ kind: "agent" as const, sourcePath: root.sourcePath })),
  ];

  const candidates: BackupAssetCandidate[] = await Promise.all(
    rawCandidates.map(async (candidate) => {
      const exists = await pathExists(candidate.sourcePath);
      return Object.assign({}, candidate, {
        exists,
        canonicalPath: exists
          ? await resolveBackupSourcePath(candidate.sourcePath, stateDir)
          : path.resolve(candidate.sourcePath),
      });
    }),
  );
  for (const configuredPath of [
    { kind: "config" as const, sourcePath: path.resolve(configPath) },
    { kind: "credentials" as const, sourcePath: path.resolve(oauthDir) },
  ]) {
    if (isSymlinkPath(configuredPath.sourcePath)) {
      candidates.push({
        ...configuredPath,
        canonicalPath: configuredPath.sourcePath,
        exists: true,
      });
    }
  }
  for (const sourcePath of resolveManagedSkillSymlinkTargetCandidates({
    stateDir,
    ownerRoots: candidates.map((candidate) => candidate.canonicalPath),
    limits: params.skillDiscoveryLimits ?? resolveSkillDiscoveryLimits(),
  })) {
    candidates.push({
      kind: "managed skill",
      sourcePath,
      canonicalPath: sourcePath,
      exists: true,
    });
  }

  const uniqueCandidates: BackupAssetCandidate[] = [];
  const skipped: SkippedBackupAsset[] = [];
  const seenCanonicalPaths = new Set<string>();
  for (const candidate of candidates.toSorted(compareCandidates)) {
    const privateSelection = isUpdateCapturePath(candidate.sourcePath, stateDir);
    const privateTarget =
      candidate.canonicalPath !== candidate.sourcePath &&
      isUpdateCapturePath(candidate.canonicalPath, stateDir);
    if (privateSelection || privateTarget) {
      skipped.push({
        kind: candidate.kind,
        sourcePath: candidate.sourcePath,
        displayPath: shortenHomePath(candidate.sourcePath),
        reason: "private",
      });
      continue;
    }
    if (seenCanonicalPaths.has(candidate.canonicalPath)) {
      continue;
    }
    seenCanonicalPaths.add(candidate.canonicalPath);
    uniqueCandidates.push(candidate);
  }
  const included: BackupAsset[] = [];

  for (const candidate of uniqueCandidates) {
    if (!candidate.exists) {
      if (
        candidate.kind === "agent" &&
        agentRoots.some(
          (root) =>
            root.sourcePath === candidate.canonicalPath &&
            root.sourcePath === path.join(canonicalStateDir, "agents", root.agentId, "agent"),
        )
      ) {
        continue;
      }
      skipped.push({
        kind: candidate.kind,
        sourcePath: candidate.sourcePath,
        displayPath: shortenHomePath(candidate.sourcePath),
        reason: "missing",
      });
      continue;
    }

    const coveredBy = included.find((asset) =>
      candidate.kind === "config" || candidate.kind === "credentials"
        ? isOwnedPathCoveredBy(candidate.canonicalPath, asset.sourcePath)
        : isPathInside(asset.sourcePath, candidate.canonicalPath),
    );
    if (coveredBy) {
      skipped.push({
        kind: candidate.kind,
        sourcePath: candidate.canonicalPath,
        displayPath: shortenHomePath(candidate.canonicalPath),
        reason: "covered",
        coveredBy: coveredBy.displayPath,
      });
      continue;
    }

    included.push({
      kind: candidate.kind,
      sourcePath: candidate.canonicalPath,
      displayPath: shortenHomePath(candidate.canonicalPath),
      archivePath: buildBackupArchivePath(archiveRoot, candidate.canonicalPath),
    });
  }

  const regenerableRoots = resources.regenerableRoots.filter(
    (resource) =>
      !resources.isIncluded(resource.sourcePath) &&
      included.some((asset) => isPathInside(asset.sourcePath, resource.sourcePath)),
  );
  const regenerableResourceExists = await Promise.all(
    regenerableRoots.map((resource) => pathExists(resource.sourcePath)),
  );
  for (const [index, resource] of regenerableRoots.entries()) {
    if (!regenerableResourceExists[index]) {
      continue;
    }
    skipped.push({
      kind: resource.kind,
      sourcePath: resource.sourcePath,
      displayPath: shortenHomePath(resource.sourcePath),
      reason: "regenerable",
    });
  }
  for (const file of params.excludedMigrationBackupPaths ?? []) {
    skipped.push({
      kind: "migration backup",
      sourcePath: path.resolve(file),
      displayPath: shortenHomePath(path.resolve(file)),
      reason: "excluded",
    });
  }

  return {
    stateDir,
    configPath,
    oauthDir,
    workspaceDirs: workspaceDirs.map((entry) => path.resolve(entry)),
    configCapture: params.configCapture,
    resources,
    included,
    skipped,
  };
}

function compareCandidates(left: BackupAssetCandidate, right: BackupAssetCandidate): number {
  return (
    left.canonicalPath.length - right.canonicalPath.length ||
    BACKUP_ASSET_PRIORITY[left.kind] - BACKUP_ASSET_PRIORITY[right.kind] ||
    left.canonicalPath.localeCompare(right.canonicalPath)
  );
}

function resolveManagedSkillSymlinkTargetCandidates(params: {
  stateDir: string;
  ownerRoots: readonly string[];
  limits: ResolvedSkillDiscoveryLimits;
}): string[] {
  const managedSkillsDir = path.join(params.stateDir, "skills");
  const targets = new Set<string>();
  const discovered = discoverSkillCandidates({
    dir: managedSkillsDir,
    source: "openclaw-managed",
    limits: params.limits,
    allowedSymlinkTargetRealPaths: [],
  });
  for (const candidate of discovered.candidates) {
    if (isUpdateCapturePath(candidate.skillDir, params.stateDir)) {
      continue;
    }
    if (
      !loadSingleSkillDirectory({
        skillDir: candidate.skillDir,
        source: "openclaw-managed",
        rootRealPath: candidate.skillDirRealPath,
        maxBytes: params.limits.maxSkillFileBytes,
      })
    ) {
      continue;
    }

    const relativeSkillDir = path.relative(managedSkillsDir, candidate.skillDir);
    if (
      path.isAbsolute(relativeSkillDir) ||
      relativeSkillDir === ".." ||
      relativeSkillDir.startsWith(`..${path.sep}`)
    ) {
      continue;
    }
    const components = [managedSkillsDir];
    for (const segment of relativeSkillDir.split(path.sep).filter(Boolean)) {
      components.push(path.join(components.at(-1) ?? managedSkillsDir, segment));
    }
    for (const component of components) {
      if (!isSymlinkPath(component)) {
        continue;
      }
      const targetPath = tryRealpath(component);
      if (
        !targetPath ||
        params.ownerRoots.some(
          (ownerRoot) => isPathInside(ownerRoot, targetPath) || isPathInside(targetPath, ownerRoot),
        )
      ) {
        continue;
      }
      targets.add(targetPath);
    }
  }
  return [...targets];
}

export const canonicalizePathForContainment = canonicalizeContainmentRoot;

type AgentRootPurpose = "live" | "archive";

export async function resolveBackupAgentRoot(
  config: OpenClawConfig,
  agentId: string,
  purpose: AgentRootPurpose = "live",
): Promise<BackupAgentRoot> {
  const selectedPath = resolveAgentDir(config, agentId);
  const stateDir = resolveStateDir();
  assertNotUpdateCapturePath(selectedPath, stateDir);
  const sourcePath =
    purpose === "archive"
      ? await resolveBackupSourcePath(selectedPath, stateDir)
      : await canonicalizePathForContainment(selectedPath);
  return {
    agentId,
    sourcePath,
    databasePath: path.join(sourcePath, "openclaw-agent.sqlite"),
  };
}

export async function resolveBackupAgentRoots(
  config: OpenClawConfig,
  purpose: AgentRootPurpose = "live",
): Promise<BackupAgentRoot[]> {
  return await Promise.all(
    listAgentIds(config).map((agentId) => resolveBackupAgentRoot(config, agentId, purpose)),
  );
}

async function listDoctorMigrationBackups(databasePaths: readonly string[]): Promise<string[]> {
  const physicalPaths = await Promise.all(databasePaths.map(realpathOrResolve));
  const listed = await Promise.all(
    [...new Set([...databasePaths, ...physicalPaths])].map(async (configuredPath) => {
      const databasePath = path.resolve(configuredPath);
      const directory = path.dirname(databasePath);
      const names = await fs.readdir(directory).catch((error: unknown) => {
        if (isNotFoundPathError(error)) {
          return [];
        }
        throw error;
      });
      return names
        .map((name) => path.join(directory, name))
        .filter((file) => isDoctorMigrationBackupPath(databasePath, file));
    }),
  );
  return [...new Set(listed.flat())].toSorted();
}

export async function resolveBackupPlanFromDisk(
  params: {
    includeWorkspace?: boolean;
    excludeWorktreeTemplates?: boolean;
    excludeMigrationBackups?: boolean;
    localCompanion?: boolean;
    onlyConfig?: boolean;
    nowMs?: number;
    onProgress?: ReportBackupProgress;
  } = {},
) {
  if (params.onlyConfig) {
    return {
      ...(await resolveBackupPlanFromState(params)),
      databaseSelection: undefined,
      databaseConfig: undefined,
    };
  }
  assertNotUpdateCapturePath(resolveOpenClawStateSqlitePath(), resolveStateDir());
  const configSnapshot = await createConfigIO({
    observe: false,
    pluginValidation: "core-only",
  }).readConfigFileSnapshot();
  const selection = await resolveDatabaseEngineSelection(configSnapshot.config);
  const plan = await withDatabaseEngineSelection(selection, () =>
    selection.effectiveEngines.state === "postgres"
      ? resolveBackupPlanFromState(params)
      : withOpenClawStateDatabaseReadSnapshot(() => resolveBackupPlanFromState(params)),
  );
  return { ...plan, databaseSelection: selection, databaseConfig: configSnapshot.config };
}

async function resolveBackupPlanFromState(params: {
  includeWorkspace?: boolean;
  excludeWorktreeTemplates?: boolean;
  excludeMigrationBackups?: boolean;
  localCompanion?: boolean;
  onlyConfig?: boolean;
  nowMs?: number;
  onProgress?: ReportBackupProgress;
}) {
  const includeWorkspace = params.includeWorkspace ?? true;
  const onlyConfig = params.onlyConfig ?? false;
  const stateDir = resolveStateDir();
  const configPath = resolveConfigPath();
  const oauthDir = resolveOAuthDir();

  if (onlyConfig) {
    return await resolveBackupPlanFromPaths({
      stateDir,
      configPath,
      oauthDir,
      includeWorkspace: false,
      onlyConfig: true,
      nowMs: params.nowMs,
    });
  }

  const postgresState = getDatabaseEngineInput("state") !== undefined;
  const configOptions = {
    observe: false,
    ...(postgresState ? { pluginValidation: "core-only" as const } : {}),
  };
  const configRead = await createConfigIO(configOptions).readConfigFileSnapshotForWrite();
  const configSnapshot = configRead.snapshot;
  const discoverySnapshot =
    (await resolveLegacyConfigSnapshotForBackup(configSnapshot)) ?? configSnapshot;
  const configCapture = await resolveBackupConfigCapture(configRead, configOptions);
  if (discoverySnapshot.exists && !discoverySnapshot.valid) {
    throw new Error(
      `Backup discovery failed at ${shortenHomePath(discoverySnapshot.path)}: ${discoverySnapshot.issues.map((issue) => issue.message).join("; ")}. Agent and plugin ownership could not be resolved. Resolve the reported error and retry backup, or use --only-config to save the config alone.`,
    );
  }
  const discoveredWorkspaceDirs = buildCleanupPlan({
    cfg: discoverySnapshot.config,
    stateDir,
    configPath,
    oauthDir,
  }).workspaceDirs;
  const agentRoots = await resolveBackupAgentRoots(discoverySnapshot.config, "archive");
  const discoveryInput = {
    config: discoverySnapshot.config,
    env: process.env,
    stateDir,
    workspaceDirs: discoveredWorkspaceDirs,
  };
  const pluginInventory = postgresState
    ? (
        await (
          await import("../infra/backup-database-discovery.js")
        ).preparePostgresBackupDiscovery(discoveryInput)
      ).pluginInventory
    : resolveActivatedPluginBackupInventory(discoveryInput);
  if (!includeWorkspace && discoverySnapshot.valid) {
    discoveredWorkspaceDirs.push(...(await readExistingWorktreePaths(process.env)));
    const sharedWorkspaceBase = discoverySnapshot.config.agents?.defaults?.workspace?.trim();
    if (sharedWorkspaceBase) {
      discoveredWorkspaceDirs.push(resolveUserPath(sharedWorkspaceBase));
    }
  }
  const templates = params.excludeWorktreeTemplates
    ? await executeExistingOpenClawStateRead(
        { env: process.env },
        { type: "worktrees.templates.list", input: undefined },
      )
    : undefined;
  return await resolveBackupPlanFromPaths({
    stateDir,
    configPath,
    oauthDir,
    workspaceDirs: discoveredWorkspaceDirs,
    excludedWorktreeTemplateDirs: templates?.records.map((template) => template.path),
    excludedMigrationBackupPaths: params.excludeMigrationBackups
      ? await listDoctorMigrationBackups([
          resolveOpenClawStateSqlitePath(),
          ...(await resolveAgentPortRoots(discoveryInput)),
        ])
      : undefined,
    agentRoots,
    pluginInventory,
    configCapture,
    localCompanion: params.localCompanion,
    includeWorkspace,
    onProgress: params.onProgress,
    onlyConfig,
    skillDiscoveryLimits: resolveSkillDiscoveryLimits(discoverySnapshot.config),
    nowMs: params.nowMs,
  });
}
