import { realpathSync, statSync, type BigIntStats, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { isNotFoundPathError, isPathInside } from "@openclaw/fs-safe/path";
import { normalizeWindowsNamespaceAlias } from "../infra/backup-archive-path-policy.js";
import type { ReportBackupProgress } from "../infra/backup-progress.js";
import { isTransientBackupPath, isVolatileBackupPath } from "../infra/backup-volatile-filter.js";
import { hasErrnoCode } from "../infra/errno.js";
import { matchesDecodedDirent } from "../infra/file-descriptor.js";
import { walkDirectory } from "../infra/fs-safe.js";
import { isUpdateCapturePath } from "../infra/update-capture-paths.js";
import type { ResolvedPluginBackupResource } from "../plugins/manifest-backup-resources.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

export type BackupAgentRoot = Readonly<{
  agentId: string;
  sourcePath: string;
  databasePath: string;
}>;

export type BackupRegenerableKind =
  | "worktree template"
  | "agent temporary files"
  | "managed state"
  | "plugin skills"
  | "plugin resource"
  | "plugin dependencies";

type BackupRegenerableRoot = Readonly<{
  kind: BackupRegenerableKind;
  sourcePath: string;
}>;

export type BackupCoreDatabase = Readonly<
  {
    sourcePath: string;
    identity?: BigIntStats;
  } & (
    | { role: "global" | "quarantine" | "client" | "services" }
    | { role: "agent"; agentId: string }
  )
>;

export type BackupSqliteSnapshotFact = Readonly<
  { sourcePath: string; dev: bigint; ino: bigint } & (
    | { role: "global" }
    | { role: "agent"; agentId: string }
  )
>;

type BackupSourcePath = string | { parent: string; path: Buffer };

type BackupResourcePolicy = Readonly<{
  stateDir: string;
  agentRoots: readonly BackupAgentRoot[];
  regenerableRoots: readonly BackupRegenerableRoot[];
  isIncludedByOwner: (sourcePath: string) => boolean;
  isIncluded: (sourcePath: BackupSourcePath) => boolean;
  isTraversable: (sourcePath: BackupSourcePath) => boolean;
  isPackageContent: (sourcePath: string, rawParent?: string) => boolean;
  isVolatile: (sourcePath: string, rawParent?: string) => boolean;
}>;

export type BackupResourcePlan = BackupResourcePolicy &
  Readonly<{
    protectedPaths: readonly string[];
    excludedPaths: readonly string[];
    excludedRawPaths: readonly Buffer[];
    pluginResourceRoots: readonly string[];
  }>;

export type BackupResourceInventory = BackupResourcePolicy &
  Readonly<{
    coreDatabases: readonly BackupCoreDatabase[];
    coreDatabaseSourcePaths: readonly string[];
    resolveSqliteSource: (
      sourcePath: BackupSourcePath,
      identity?: BigIntStats,
    ) => BackupCoreDatabase | { role: "plugin" } | { role: "unresolvable-link" } | undefined;
  }>;

const PACKAGE_DIRECTORY = "node_modules";
const MANAGED_STATE_ROOTS = [
  ".pnpm-store",
  "dev",
  "git",
  "git-install",
  "npm",
  "npm-runtime",
  "plugin-runtime-deps",
  "tmp",
  "tools",
] as const;

async function listDefaultAgentTemporaryRoots(
  stateDir: string,
  agentRoots: readonly BackupAgentRoot[],
  onProgress?: ReportBackupProgress,
): Promise<string[]> {
  const customAgentRoots = agentRoots.filter(
    ({ agentId, sourcePath }) => sourcePath !== path.join(stateDir, "agents", agentId, "agent"),
  );
  const isCustomAgentPath = (candidate: string) =>
    customAgentRoots.some(({ sourcePath }) => isPathInside(sourcePath, candidate));
  const temporaryRoots: string[] = [];
  const discovery = { directories: 0, files: 0, probes: 0 };
  const report = (phase: "start" | "progress" | "done") =>
    onProgress?.({ stage: "agent-temporary-discovery", phase, discovery: { ...discovery } });
  report("start");
  let agentDirectories: Dirent[];
  try {
    agentDirectories = await fs.readdir(path.join(stateDir, "agents"), { withFileTypes: true });
  } catch (error) {
    if (isNotFoundPathError(error)) {
      report("done");
      return temporaryRoots;
    }
    throw error;
  }
  discovery.directories += 1;
  for (const directory of agentDirectories) {
    const agentRoot = path.join(stateDir, "agents", directory.name, "agent");
    if (
      !directory.isDirectory() ||
      isCustomAgentPath(agentRoot) ||
      !matchesDecodedDirent(path.dirname(agentRoot), directory)
    ) {
      continue;
    }
    discovery.directories += 1;
    const scan = await walkDirectory(agentRoot, {
      symlinks: "skip",
      include: (entry) => {
        if (entry.kind === "file") {
          discovery.files += 1;
          if (discovery.files % 256 === 0) {
            report("progress");
          }
        }
        return (
          entry.kind === "directory" &&
          (entry.name === "tmp" || entry.name === ".tmp") &&
          !isCustomAgentPath(entry.path)
        );
      },
      descend: (entry) => {
        if (
          entry.name === "tmp" ||
          entry.name === ".tmp" ||
          isCustomAgentPath(entry.path) ||
          !matchesDecodedDirent(entry.path, entry.dirent)
        ) {
          return false;
        }
        discovery.directories += 1;
        if (discovery.directories % 64 === 0) {
          report("progress");
        }
        return true;
      },
    });
    const failure = scan.failedDirs.find(({ error }) => !isNotFoundPathError(error));
    if (failure) {
      throw failure.error;
    }
    temporaryRoots.push(...scan.entries.map((entry) => entry.path));
  }
  report("done");
  return temporaryRoots;
}

export async function createBackupResourcePlan(params: {
  stateDir: string;
  configPaths: readonly string[];
  oauthDirs: readonly string[];
  workspaceDirs: readonly string[];
  excludedWorkspaceDirs: readonly string[];
  excludedRawPaths?: readonly Buffer[];
  excludedWorktreeTemplateDirs?: readonly string[];
  excludedMigrationBackupPaths?: readonly string[];
  agentRoots: readonly BackupAgentRoot[];
  pluginResources: readonly ResolvedPluginBackupResource[];
  pluginRoots: readonly string[];
  onlyConfig?: boolean;
  localCompanion?: boolean;
  onProgress?: ReportBackupProgress;
}): Promise<BackupResourcePlan> {
  const stateDir = path.resolve(params.stateDir);
  const pluginResourceRoots: string[] = [];
  const configPaths = new Set(params.configPaths.map((configPath) => path.resolve(configPath)));
  const agentRoots = params.agentRoots.map((root) => ({
    agentId: root.agentId,
    sourcePath: path.resolve(root.sourcePath),
    databasePath: path.resolve(root.databasePath),
  }));
  const protectedPathSet = new Set<string>([
    ...configPaths,
    resolveOpenClawStateSqlitePath({ ...process.env, OPENCLAW_STATE_DIR: stateDir }),
  ]);
  const regenerableRoots: BackupRegenerableRoot[] = [];
  const exclude = (kind: BackupRegenerableKind, sourcePath: string): void => {
    regenerableRoots.push({ kind, sourcePath: path.resolve(sourcePath) });
  };

  if (!params.onlyConfig) {
    for (const directory of [...params.oauthDirs, ...params.workspaceDirs]) {
      protectedPathSet.add(path.resolve(directory));
    }
    for (const root of agentRoots) {
      protectedPathSet.add(root.sourcePath);
      protectedPathSet.add(root.databasePath);
    }
    for (const root of MANAGED_STATE_ROOTS) {
      exclude("managed state", path.join(stateDir, root));
    }
    for (const templateDir of params.excludedWorktreeTemplateDirs ?? []) {
      exclude("worktree template", templateDir);
    }
    for (const temporaryRoot of await listDefaultAgentTemporaryRoots(
      stateDir,
      agentRoots,
      params.onProgress,
    )) {
      exclude("agent temporary files", temporaryRoot);
    }
    exclude("plugin skills", path.join(stateDir, "plugin-skills"));

    for (const resource of params.pluginResources) {
      if (resource.profile === "local-companion" && !params.localCompanion) {
        continue;
      }
      const anchors = resource.scope === "state" ? [{ sourcePath: stateDir }] : agentRoots;
      for (const anchor of anchors) {
        const sourcePath = path.resolve(anchor.sourcePath, ...resource.relativePath.split("/"));
        if (!isPathInside(anchor.sourcePath, sourcePath)) {
          throw new Error(
            `Plugin ${resource.pluginId} backup resource escapes its ${resource.scope} root: ${resource.relativePath}`,
          );
        }
        if (resource.disposition === "include") {
          protectedPathSet.add(sourcePath);
          pluginResourceRoots.push(sourcePath);
        } else {
          exclude("plugin resource", sourcePath);
        }
      }
    }
    for (const pluginRoot of params.pluginRoots) {
      exclude("plugin dependencies", path.join(pluginRoot, PACKAGE_DIRECTORY));
    }
  }

  const uniqueRegenerableRoots = dedupeByKey(
    regenerableRoots.toSorted(
      (left, right) =>
        left.sourcePath.localeCompare(right.sourcePath) || left.kind.localeCompare(right.kind),
    ),
    (resource) => `${resource.kind}\0${resource.sourcePath}`,
  );
  const protectedPaths = [...protectedPathSet].toSorted();
  const excludedPaths = [
    ...uniqueRegenerableRoots.map((resource) => resource.sourcePath),
    ...new Set(
      [...params.excludedWorkspaceDirs, ...(params.excludedMigrationBackupPaths ?? [])].map(
        (excluded) => path.resolve(excluded),
      ),
    ),
  ].toSorted((left, right) => right.length - left.length || left.localeCompare(right));

  const resources = {
    stateDir,
    agentRoots,
    regenerableRoots: uniqueRegenerableRoots,
    protectedPaths,
    excludedPaths,
    excludedRawPaths: params.excludedRawPaths ?? [],
    pluginResourceRoots,
  };
  return { ...resources, ...createBackupPathPolicy(resources) };
}

function createBackupPathPolicy({
  stateDir,
  agentRoots,
  regenerableRoots,
  protectedPaths,
  excludedPaths,
  excludedRawPaths,
}: Pick<
  BackupResourcePlan,
  | "stateDir"
  | "agentRoots"
  | "regenerableRoots"
  | "protectedPaths"
  | "excludedPaths"
  | "excludedRawPaths"
>): BackupResourcePolicy {
  const isIncludedByOwner = (sourcePath: string): boolean => {
    const candidate = path.resolve(sourcePath);
    // Both paths are normalized. Reject unrelated POSIX roots before resolving
    // their relative path for every file; Windows keeps its case/alias rules.
    const exclusion = excludedPaths.find(
      (excludedPath) =>
        (process.platform === "win32" || candidate.startsWith(excludedPath)) &&
        isPathInside(excludedPath, candidate),
    );
    if (!exclusion) {
      return true;
    }
    return protectedPaths.some(
      (protectedPath) =>
        isPathInside(protectedPath, candidate) && isPathInside(exclusion, protectedPath),
    );
  };
  const isIncluded = (sourcePath: BackupSourcePath): boolean => {
    if (typeof sourcePath !== "string") {
      return (
        isIncludedByOwner(sourcePath.parent) &&
        !isUpdateCapturePath(sourcePath.path, stateDir) &&
        !excludedRawPaths.some((target) => target.equals(sourcePath.path))
      );
    }
    const candidate = path.resolve(sourcePath);
    return !isUpdateCapturePath(candidate, stateDir) && isIncludedByOwner(candidate);
  };
  const isTraversable = (sourcePath: BackupSourcePath): boolean => {
    if (typeof sourcePath !== "string") {
      return isIncluded(sourcePath);
    }
    const candidate = path.resolve(sourcePath);
    if (isUpdateCapturePath(candidate, stateDir)) {
      return false;
    }
    return (
      isIncludedByOwner(candidate) ||
      protectedPaths.some((protectedPath) => isPathInside(candidate, protectedPath))
    );
  };
  const isPackageContent = (sourcePath: string, rawParent?: string): boolean => {
    const candidate = path.resolve(sourcePath);
    if (!candidate.includes(PACKAGE_DIRECTORY) || !isPathInside(stateDir, rawParent ?? candidate)) {
      return false;
    }
    const segments = path.relative(stateDir, candidate).split(path.sep);
    if (
      segments[0] === "agents" &&
      segments[1] &&
      (segments.length === 2 ||
        (segments[2] === "agent" &&
          (segments.length === 3 ||
            (segments.length === 4 &&
              /^openclaw-agent\.sqlite(?:-wal|-shm|-journal)?$/u.test(segments[3] ?? "")))))
    ) {
      return false;
    }
    return (
      segments.includes(PACKAGE_DIRECTORY) &&
      !protectedPaths.some(
        (protectedPath) =>
          isPathInside(protectedPath, rawParent ?? candidate) ||
          (!rawParent && isPathInside(candidate, protectedPath)),
      )
    );
  };
  const volatilePlan = { stateDirs: [stateDir] };
  const isVolatile = (sourcePath: string, rawParent?: string): boolean => {
    const candidate = path.resolve(sourcePath);
    const ownedPath = protectedPaths.some((protectedPath) =>
      isPathInside(protectedPath, rawParent ?? candidate),
    );
    return (
      ((rawParent !== undefined ||
        (candidate !== stateDir &&
          !protectedPaths.some((protectedPath) => isPathInside(candidate, protectedPath)))) &&
        isTransientBackupPath(candidate)) ||
      (!ownedPath && isVolatileBackupPath(candidate, volatilePlan))
    );
  };

  return {
    stateDir,
    agentRoots,
    regenerableRoots,
    isIncludedByOwner,
    isIncluded,
    isTraversable,
    isPackageContent,
    isVolatile,
  };
}

export function sealBackupResourceInventory(
  resources: BackupResourcePlan,
  coreDatabases: readonly BackupCoreDatabase[],
): BackupResourceInventory {
  const owners: BackupCoreDatabase[] = [];
  const ownersByPath = new Map<string, BackupCoreDatabase>();
  const ownersByRealpath = new Map<string, BackupCoreDatabase>();
  for (const database of coreDatabases) {
    const sourcePath = path.resolve(normalizeWindowsNamespaceAlias(database.sourcePath));
    const realPath = database.identity ? realpathSync(sourcePath) : sourcePath;
    const previous =
      ownersByRealpath.get(realPath) ??
      owners.find(
        (owner) =>
          owner.identity &&
          database.identity &&
          sameFileIdentity(owner.identity, database.identity),
      );
    if (
      previous &&
      (previous.role !== database.role ||
        (previous.role === "agent" &&
          database.role === "agent" &&
          previous.agentId !== database.agentId))
    ) {
      throw new Error(`SQLite path aliases multiple core database owners: ${sourcePath}`);
    }
    const owner = previous ?? { ...database, sourcePath };
    const archiveOwner = ownersByPath.get(sourcePath);
    if (archiveOwner && archiveOwner !== owner) {
      throw new Error(`SQLite path aliases multiple core database owners: ${sourcePath}`);
    }
    if (!previous) {
      owners.push(owner);
    }
    ownersByPath.set(sourcePath, owner);
    ownersByRealpath.set(realPath, owner);
  }
  const protectedPaths = [
    ...new Set([...resources.protectedPaths, ...ownersByPath.keys()]),
  ].toSorted();
  const resolveSqliteSource: BackupResourceInventory["resolveSqliteSource"] = (
    sourcePath,
    identity,
  ) => {
    const candidate =
      typeof sourcePath === "string"
        ? path.resolve(normalizeWindowsNamespaceAlias(sourcePath))
        : sourcePath.parent;
    const exact = typeof sourcePath === "string" ? ownersByPath.get(candidate) : undefined;
    let current = identity;
    let unresolvableLink = false;
    if (!exact && !current) {
      try {
        current = statSync(typeof sourcePath === "string" ? candidate : sourcePath.path, {
          bigint: true,
          throwIfNoEntry: false,
        });
      } catch (error) {
        if (!hasErrnoCode(error, "ELOOP")) {
          throw error;
        }
        unresolvableLink = true;
      }
    }
    const owner =
      exact ??
      (current
        ? owners.find(
            (database) => database.identity && sameFileIdentity(database.identity, current),
          )
        : undefined);
    return (
      owner ??
      (resources.pluginResourceRoots.some((root) => isPathInside(root, candidate))
        ? { role: "plugin" }
        : unresolvableLink
          ? { role: "unresolvable-link" }
          : undefined)
    );
  };

  return {
    ...createBackupPathPolicy({ ...resources, protectedPaths }),
    coreDatabases: owners,
    coreDatabaseSourcePaths: [...ownersByPath]
      .filter(([, owner]) => owner.identity)
      .map(([sourcePath]) => sourcePath),
    resolveSqliteSource,
  };
}

export function describeCapturedBackupSqliteSnapshots(
  inventory: BackupResourceInventory,
  capturedSourcePaths: readonly string[],
): readonly BackupSqliteSnapshotFact[] {
  const capturedPaths = new Set(capturedSourcePaths);
  return inventory.coreDatabases.flatMap((owner) =>
    (owner.role === "global" || owner.role === "agent") &&
    owner.identity &&
    capturedPaths.has(owner.sourcePath)
      ? [
          {
            sourcePath: owner.sourcePath,
            dev: owner.identity.dev,
            ino: owner.identity.ino,
            ...(owner.role === "agent"
              ? { role: "agent" as const, agentId: owner.agentId }
              : { role: "global" as const }),
          },
        ]
      : [],
  );
}
