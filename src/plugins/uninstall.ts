import { readdirSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { visitConfigValueTree } from "../config/value-tree.js";
import { hasErrnoCode, isMissingPathError } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { runInstallCommand } from "../infra/install-command.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { readOpenClawManagedNpmRootOverrides } from "../infra/npm-managed-root.js";
import { pathMayExistSync } from "../infra/path-existence.js";
import { createSafeNpmInstallEnv } from "../infra/safe-package-install.js";
import {
  isPluginNpmManagedPath,
  isPluginNpmProjectDir,
  resolveDefaultPluginGitDir,
  resolveDefaultPluginNpmDir,
  resolvePluginInstallDir,
  resolvePluginNpmGenerationProjectDirPrefix,
  resolvePluginNpmProjectDir,
  resolvePluginNpmProjectsDir,
} from "./install-paths.js";
import { hasRetainedManagedNpmInstallMarker } from "./managed-npm-retention.js";
import { relinkOpenClawPeerDependenciesInManagedNpmRoot } from "./plugin-peer-link.js";
import { defaultSlotIdForKey, resolveRetainedContextEngineIds } from "./slots.js";
import {
  isUninstallPathInsideOrEqual,
  resolveComparableUninstallPath,
  type PluginConfigUninstallActions,
} from "./uninstall-config.js";
import { pruneManagedNpmPeerDependenciesAfterUninstall } from "./uninstall-managed-npm.js";
import {
  mergePluginConfigUninstallActions,
  removePluginInstallOwnerFromConfig,
  removePluginRuntimePolicyFromConfig,
} from "./uninstall-package-config.js";
import {
  prepareConfigForDisabledPluginSet,
  resolvePluginPackageUninstallPlan,
} from "./uninstall-package-plan.js";

export { resolveUninstallChannelConfigKeys } from "./uninstall-config.js";

type UninstallActions = PluginConfigUninstallActions & {
  directory: boolean;
};

const UNINSTALL_ACTION_LABELS = {
  entry: "plugin settings",
  install: "install record",
  allowlist: "allowlist entry",
  denylist: "denylist entry",
  loadPath: "load path",
  memorySlot: "memory slot",
  contextEngineSlot: "context engine slot",
  channelConfig: "channel config",
  directory: "directory",
} satisfies Record<keyof UninstallActions, string>;

export function formatUninstallActionLabels(
  actions: UninstallActions,
  preview?: { channelConfigKeys: readonly string[] },
): string[] {
  // SAFETY: The label table is checked against every UninstallActions key.
  return (Object.keys(UNINSTALL_ACTION_LABELS) as Array<keyof UninstallActions>).flatMap((key) => {
    if (!actions[key]) {
      return [];
    }
    if (preview) {
      if (key === "memorySlot" || key === "contextEngineSlot") {
        const slot = key === "memorySlot" ? "memory" : "contextEngine";
        return [`${UNINSTALL_ACTION_LABELS[key]} (will reset to "${defaultSlotIdForKey(slot)}")`];
      }
      if (key === "channelConfig") {
        return preview.channelConfigKeys.map(
          (id) => `${UNINSTALL_ACTION_LABELS.channelConfig} (channels.${id})`,
        );
      }
    }
    return [UNINSTALL_ACTION_LABELS[key]];
  });
}

export type PluginUninstallDirectoryRemoval = {
  target: string;
  additionalTargets?: string[];
  retainedTargets?: string[];
  warnings?: string[];
  inspectionFailedTargets?: string[];
  cleanup?:
    | {
        kind: "npm";
        npmRoot: string;
        packageName: string;
        rootKind: "legacy-shared" | "isolated-project";
      }
    | {
        kind: "git";
        parentDir: string;
      };
};

type PluginUninstallPlanResult =
  | {
      ok: true;
      config: OpenClawConfig;
      pluginId: string;
      runtimePluginIds: string[];
      actions: UninstallActions;
      directoryRemoval: PluginUninstallDirectoryRemoval | null;
    }
  | { ok: false; error: string };

function resolveSiblingManagedNpmProjectDirs(params: {
  npmRoot: string;
  packageName: string;
  referencedPaths: readonly string[];
}): {
  additionalTargets: string[];
  retainedTargets: string[];
  warnings: string[];
  inspectionFailedTargets: string[];
} {
  const projectsDir = path.dirname(path.resolve(params.npmRoot));
  const npmDir = path.dirname(projectsDir);
  const candidates = new Set<string>([
    resolvePluginNpmProjectDir({ npmDir, packageName: params.packageName }),
  ]);
  const generationPrefix = resolvePluginNpmGenerationProjectDirPrefix(params.packageName);
  try {
    for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(generationPrefix)) {
        candidates.add(path.join(projectsDir, entry.name));
      }
    }
  } catch (error) {
    if (isMissingPathError(error) && !hasErrnoCode(error, "ENOTDIR")) {
      return {
        additionalTargets: [],
        retainedTargets: [],
        warnings: [],
        inspectionFailedTargets: [],
      };
    }
    return {
      additionalTargets: [],
      retainedTargets: [],
      warnings: [
        `Could not inspect older plugin project folders in ${projectsDir}: ${formatErrorMessage(error)}. Leftover folders may remain; fix the filesystem problem and run uninstall again to retry cleanup.`,
      ],
      inspectionFailedTargets: [projectsDir],
    };
  }
  const additionalTargets: string[] = [];
  const retainedTargets: string[] = [];
  for (const candidate of [...candidates].toSorted()) {
    if (path.resolve(candidate) === path.resolve(params.npmRoot)) {
      continue;
    }
    const packageDir = path.join(candidate, "node_modules", ...params.packageName.split("/"));
    // A canonical owned root whose package directory is already gone is a
    // partially removed leftover; keep it eligible so retry can finish it.
    if (
      !pathMayExistSync(candidate) ||
      !isPluginNpmProjectDir({ packageName: params.packageName, projectDir: candidate, npmDir })
    ) {
      continue;
    }
    if (
      params.referencedPaths.some((referencedPath) =>
        isUninstallPathInsideOrEqual(candidate, referencedPath),
      ) ||
      // Any retained marker defers this generation to the Gateway
      // retirement owner, which protects paths a running Gateway may use.
      hasRetainedManagedNpmInstallMarker(packageDir)
    ) {
      retainedTargets.push(candidate);
    } else {
      additionalTargets.push(candidate);
    }
  }
  return { additionalTargets, retainedTargets, warnings: [], inspectionFailedTargets: [] };
}

function resolveUninstallDirectoryRemoval(params: {
  pluginId: string;
  hasInstall: boolean;
  installRecord?: PluginInstallRecord;
  extensionsDir?: string;
  referencedPaths?: readonly string[];
  includeLeftoverProjectDirs?: boolean;
}): PluginUninstallDirectoryRemoval | null {
  if (!params.hasInstall || isLinkedPathInstallRecord(params.installRecord)) {
    return null;
  }

  const npmManagedInstall = resolveNpmManagedInstall({
    installRecord: params.installRecord,
    extensionsDir: params.extensionsDir,
  });
  if (npmManagedInstall) {
    const { installPath, ...cleanup } = npmManagedInstall;
    const siblings =
      cleanup.rootKind === "isolated-project" && params.includeLeftoverProjectDirs !== false
        ? resolveSiblingManagedNpmProjectDirs({
            npmRoot: cleanup.npmRoot,
            packageName: cleanup.packageName,
            referencedPaths: params.referencedPaths ?? [],
          })
        : {
            additionalTargets: [],
            retainedTargets: [],
            warnings: [],
            inspectionFailedTargets: [],
          };
    return {
      target: installPath,
      ...(siblings.additionalTargets.length
        ? { additionalTargets: siblings.additionalTargets }
        : {}),
      ...(siblings.retainedTargets.length ? { retainedTargets: siblings.retainedTargets } : {}),
      ...(siblings.warnings.length ? { warnings: siblings.warnings } : {}),
      ...(siblings.inspectionFailedTargets.length
        ? { inspectionFailedTargets: siblings.inspectionFailedTargets }
        : {}),
      cleanup: { kind: "npm", ...cleanup },
    };
  }
  const gitManagedInstall = resolveGitManagedInstall({
    installRecord: params.installRecord,
    extensionsDir: params.extensionsDir,
  });
  if (gitManagedInstall) {
    return {
      target: gitManagedInstall.installPath,
      cleanup: { kind: "git", parentDir: gitManagedInstall.parentDir },
    };
  }

  let defaultPath: string;
  try {
    defaultPath = resolvePluginInstallDir(params.pluginId, params.extensionsDir);
  } catch {
    return null;
  }

  const configuredPath = params.installRecord?.installPath;
  if (!configuredPath) {
    return { target: defaultPath };
  }

  if (path.resolve(configuredPath) === path.resolve(defaultPath)) {
    return { target: configuredPath };
  }

  if (params.extensionsDir && isUninstallPathInsideOrEqual(params.extensionsDir, configuredPath)) {
    const isExtensionsRoot =
      resolveComparableUninstallPath(params.extensionsDir) ===
      resolveComparableUninstallPath(configuredPath);
    return { target: isExtensionsRoot ? defaultPath : configuredPath };
  }

  const recordedManagedPath = resolveRecordedManagedInstallPath({
    pluginId: params.pluginId,
    installPath: configuredPath,
  });
  if (recordedManagedPath) {
    return { target: recordedManagedPath };
  }

  return { target: defaultPath };
}

function resolveNpmManagedInstall(params: {
  installRecord?: PluginInstallRecord;
  extensionsDir?: string;
}): {
  installPath: string;
  npmRoot: string;
  packageName: string;
  rootKind: "legacy-shared" | "isolated-project";
} | null {
  const installPath = params.installRecord?.installPath?.trim();
  if (params.installRecord?.source !== "npm" || !installPath) {
    return null;
  }

  const npmRoots = new Set<string>();
  if (params.extensionsDir) {
    npmRoots.add(path.join(path.dirname(path.resolve(params.extensionsDir)), "npm"));
  }
  npmRoots.add(resolveDefaultPluginNpmDir());

  for (const npmRoot of npmRoots) {
    const nodeModulesRoot = path.join(npmRoot, "node_modules");
    if (
      isUninstallPathInsideOrEqual(nodeModulesRoot, installPath) &&
      resolveComparableUninstallPath(nodeModulesRoot) !==
        resolveComparableUninstallPath(installPath)
    ) {
      const packageName = resolveNpmPackageNameFromInstallPath({ installPath, nodeModulesRoot });
      return packageName ? { installPath, npmRoot, packageName, rootKind: "legacy-shared" } : null;
    }
    const projectMatch = resolveNpmManagedProjectInstall({
      installPath,
      projectsDir: resolvePluginNpmProjectsDir(npmRoot),
    });
    if (projectMatch) {
      return projectMatch;
    }
  }
  return null;
}

function resolveNpmManagedProjectInstall(params: { installPath: string; projectsDir: string }): {
  installPath: string;
  npmRoot: string;
  packageName: string;
  rootKind: "isolated-project";
} | null {
  if (
    !isUninstallPathInsideOrEqual(params.projectsDir, params.installPath) ||
    resolveComparableUninstallPath(params.projectsDir) ===
      resolveComparableUninstallPath(params.installPath)
  ) {
    return null;
  }
  const relativePath = path.relative(
    path.resolve(params.projectsDir),
    path.resolve(params.installPath),
  );
  const segments = relativePath.split(path.sep).filter(Boolean);
  if (segments.length < 3 || segments[1] !== "node_modules") {
    return null;
  }
  const npmRoot = path.join(params.projectsDir, segments[0] ?? "");
  const npmDir = path.dirname(params.projectsDir);
  if (!isUninstallPathInsideOrEqual(npmDir, params.installPath)) {
    return null;
  }
  const nodeModulesRoot = path.join(npmRoot, "node_modules");
  const packageName = resolveNpmPackageNameFromInstallPath({
    installPath: params.installPath,
    nodeModulesRoot,
  });
  if (
    !packageName ||
    resolveComparableUninstallPath(params.installPath) !==
      resolveComparableUninstallPath(path.join(nodeModulesRoot, ...packageName.split("/")))
  ) {
    return null;
  }
  const ownsProjectRoot = isPluginNpmProjectDir({
    packageName,
    projectDir: npmRoot,
    npmDir,
  });
  return {
    installPath: ownsProjectRoot ? npmRoot : params.installPath,
    npmRoot,
    packageName,
    rootKind: "isolated-project",
  };
}

function resolveNpmPackageNameFromInstallPath(params: {
  installPath: string;
  nodeModulesRoot: string;
}): string | null {
  const relativePath = path.relative(
    path.resolve(params.nodeModulesRoot),
    path.resolve(params.installPath),
  );
  if (!relativePath || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    return null;
  }
  const segments = relativePath.split(path.sep).filter(Boolean);
  if (segments.length < 1) {
    return null;
  }
  if (segments[0]?.startsWith("@")) {
    return segments.length >= 2 ? `${segments[0]}/${segments[1]}` : null;
  }
  return segments[0] ?? null;
}

function resolveGitManagedInstall(params: {
  installRecord?: PluginInstallRecord;
  extensionsDir?: string;
}): { installPath: string; parentDir: string } | null {
  const installPath = params.installRecord?.installPath?.trim();
  if (params.installRecord?.source !== "git" || !installPath) {
    return null;
  }

  const gitRoots = new Set<string>();
  if (params.extensionsDir) {
    gitRoots.add(path.join(path.dirname(path.resolve(params.extensionsDir)), "git"));
  }
  gitRoots.add(resolveDefaultPluginGitDir());

  for (const gitRoot of gitRoots) {
    if (
      isUninstallPathInsideOrEqual(gitRoot, installPath) &&
      resolveComparableUninstallPath(gitRoot) !== resolveComparableUninstallPath(installPath)
    ) {
      return { installPath, parentDir: path.dirname(installPath) };
    }
  }
  return null;
}

function resolveRecordedManagedInstallPath(params: {
  pluginId: string;
  installPath: string;
}): string | null {
  const resolvedInstallPath = path.resolve(params.installPath);
  const recordedExtensionsDir = path.dirname(resolvedInstallPath);
  if (path.basename(recordedExtensionsDir) !== "extensions") {
    return null;
  }

  try {
    const canonicalInstallPath = path.resolve(
      resolvePluginInstallDir(params.pluginId, recordedExtensionsDir),
    );
    return canonicalInstallPath === resolvedInstallPath ? params.installPath : null;
  } catch {
    return null;
  }
}

function isLinkedPathInstallRecord(installRecord: PluginInstallRecord | undefined): boolean {
  if (installRecord?.source !== "path") {
    return false;
  }
  if (!installRecord.sourcePath || !installRecord.installPath) {
    return true;
  }
  return (
    resolveComparableUninstallPath(installRecord.sourcePath) ===
    resolveComparableUninstallPath(installRecord.installPath)
  );
}

type UninstallPluginParams = {
  config: OpenClawConfig;
  pluginId: string;
  channelIds?: string[];
  deleteFiles?: boolean;
  extensionsDir?: string;
  includeLeftoverProjectDirs?: boolean;
};

function collectConfiguredPaths(config: OpenClawConfig): string[] {
  const configuredPaths: string[] = [];
  visitConfigValueTree(config, (value) => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (path.isAbsolute(trimmed) || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        configuredPaths.push(resolveUserPath(trimmed));
      }
    }
    return true;
  });
  return configuredPaths;
}

export function planPluginUninstall(params: UninstallPluginParams): PluginUninstallPlanResult {
  const { config, pluginId, channelIds, deleteFiles = true, extensionsDir } = params;
  const packagePlan = resolvePluginPackageUninstallPlan(params);
  const retainedEnginePluginIds = Object.keys(
    config.plugins?.installs?.[pluginId]?.contextEngineIdsByPlugin ?? {},
  );
  const runtimePluginIds = [
    ...new Set([...(packagePlan?.runtimePluginIds ?? [pluginId]), ...retainedEnginePluginIds]),
  ];

  const entries = config.plugins?.entries ?? {};
  const installs = config.plugins?.installs ?? {};
  const hasEntry = runtimePluginIds.some((entryId) => Object.hasOwn(entries, entryId));
  const hasInstall = Object.hasOwn(installs, pluginId);
  const installRecord = hasInstall ? installs[pluginId] : undefined;

  let newConfig = config;
  let configActions = mergePluginConfigUninstallActions();
  for (const configPluginId of new Set(runtimePluginIds)) {
    const removal = removePluginRuntimePolicyFromConfig(newConfig, configPluginId, {
      channelIds,
      contextEngineIds: resolveRetainedContextEngineIds(config, configPluginId, runtimePluginIds),
      loadPaths: packagePlan?.runtimeLoadPaths ? [...packagePlan.runtimeLoadPaths] : undefined,
    });
    newConfig = removal.config;
    configActions = mergePluginConfigUninstallActions(configActions, removal.actions);
  }
  const ownerRemoval = removePluginInstallOwnerFromConfig(newConfig, pluginId);
  newConfig = ownerRemoval.config;
  configActions = mergePluginConfigUninstallActions(configActions, ownerRemoval.actions);

  if (hasInstall && runtimePluginIds.length > 0) {
    newConfig = prepareConfigForDisabledPluginSet(newConfig, runtimePluginIds);
  }

  if (!hasEntry && !hasInstall && !Object.values(configActions).some(Boolean)) {
    return { ok: false, error: `Plugin not found: ${pluginId}` };
  }

  const actions: UninstallActions = {
    ...configActions,
    directory: false,
  };

  return {
    ok: true,
    config: newConfig,
    pluginId,
    runtimePluginIds,
    actions,
    directoryRemoval: deleteFiles
      ? resolveUninstallDirectoryRemoval({
          pluginId,
          hasInstall,
          installRecord,
          extensionsDir,
          referencedPaths: [
            ...Object.entries(installs).flatMap(([installId, record]) =>
              installId !== pluginId && record.installPath ? [record.installPath] : [],
            ),
            ...(config.plugins?.load?.paths ?? []),
            ...(packagePlan?.runtimeLoadPaths ?? []),
            ...collectConfiguredPaths(config),
          ],
          includeLeftoverProjectDirs: params.includeLeftoverProjectDirs,
        })
      : null,
  };
}

function isOwnedNpmRemoval(removal: PluginUninstallDirectoryRemoval): boolean {
  const cleanup = removal.cleanup;
  if (cleanup?.kind !== "npm") {
    return true;
  }
  const projectsDir = path.dirname(cleanup.npmRoot);
  const projectRoot = cleanup.rootKind === "isolated-project";
  if (projectRoot !== (path.basename(projectsDir) === "projects")) {
    return false;
  }
  const npmDir = projectRoot ? path.dirname(projectsDir) : cleanup.npmRoot;
  if (
    projectRoot
      ? !isPluginNpmManagedPath({ managedPath: cleanup.npmRoot, npmDir })
      : !pathMayExistSync(npmDir) || !isPluginNpmManagedPath({ managedPath: npmDir, npmDir })
  ) {
    return false;
  }
  const manifestPath = path.join(cleanup.npmRoot, "package.json");
  if (
    pathMayExistSync(manifestPath) &&
    !isPluginNpmManagedPath({ managedPath: manifestPath, npmDir })
  ) {
    return false;
  }
  if (path.resolve(removal.target) === path.resolve(cleanup.npmRoot)) {
    return (
      projectRoot &&
      isPluginNpmProjectDir({
        npmDir,
        packageName: cleanup.packageName,
        projectDir: cleanup.npmRoot,
      })
    );
  }
  const expectedPackageDir = path.join(
    cleanup.npmRoot,
    "node_modules",
    ...cleanup.packageName.split("/"),
  );
  if (path.resolve(removal.target) !== path.resolve(expectedPackageDir)) {
    return false;
  }
  return (
    !pathMayExistSync(removal.target) ||
    isPluginNpmManagedPath({
      managedPath: removal.target,
      npmDir,
    })
  );
}

async function applySinglePluginUninstallDirectoryRemoval(
  removal: PluginUninstallDirectoryRemoval | null,
  beforePersistentApply?: () => void,
): Promise<{ directoryRemoved: boolean; warnings: string[] }> {
  if (!removal) {
    return { directoryRemoved: false, warnings: [] };
  }

  const existed = pathMayExistSync(removal.target);
  const warnings: string[] = [];
  let rethrowAuthorityFailure: (() => never) | undefined;
  const assertPersistentApply = () => {
    try {
      beforePersistentApply?.();
    } catch (error) {
      rethrowAuthorityFailure = () => {
        throw error;
      };
      throw error;
    }
  };
  const warn = (message: string, error: unknown) => {
    rethrowAuthorityFailure?.();
    warnings.push(`${message}: ${formatErrorMessage(error)}`);
  };
  if (!existed && removal.cleanup?.kind !== "npm") {
    return { directoryRemoved: false, warnings };
  }

  const usesLegacySharedNpmRoot =
    removal.cleanup?.kind === "npm" && removal.cleanup.rootKind === "legacy-shared";
  const npmCleanupManifestPath =
    removal.cleanup?.kind === "npm" ? path.join(removal.cleanup.npmRoot, "package.json") : "";
  const npmCleanupManifestExists =
    removal.cleanup?.kind === "npm"
      ? await fs
          .access(npmCleanupManifestPath)
          .then(() => true)
          .catch(() => false)
      : false;

  if (!existed && removal.cleanup?.kind === "npm" && !npmCleanupManifestExists) {
    return { directoryRemoved: false, warnings };
  }

  const ownershipWarning = `Refused to remove npm path without verified package ownership: ${removal.target}`;
  if (!isOwnedNpmRemoval(removal)) {
    return { directoryRemoved: false, warnings: [ownershipWarning] };
  }
  if (removal.cleanup?.kind === "npm" && npmCleanupManifestExists && usesLegacySharedNpmRoot) {
    assertPersistentApply();
    const uninstall = await runInstallCommand(
      resolveNpmCommand([
        "uninstall",
        "--loglevel=error",
        "--legacy-peer-deps",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        removal.cleanup.packageName,
      ]),
      {
        cwd: removal.cleanup.npmRoot,
        timeoutMs: 300_000,
        env: createSafeNpmInstallEnv(process.env, {
          legacyPeerDeps: true,
          npmConfigCwd: removal.cleanup.npmRoot,
          packageLock: true,
          quiet: true,
        }),
      },
    );
    if (uninstall.code !== 0) {
      warnings.push(
        `Failed to prune npm dependencies for plugin package ${removal.cleanup.packageName}: ${
          uninstall.stderr.trim() ||
          uninstall.stdout.trim() ||
          `npm exited with code ${uninstall.code}`
        }`,
      );
    }
    try {
      const managedOverrides = await readOpenClawManagedNpmRootOverrides();
      const warning = await pruneManagedNpmPeerDependenciesAfterUninstall({
        npmRoot: removal.cleanup.npmRoot,
        packageName: removal.cleanup.packageName,
        managedOverrides,
        beforePersistentApply: assertPersistentApply,
      });
      if (warning) {
        warnings.push(warning);
      }
    } catch (error) {
      warn(
        `Failed to sync managed peer dependencies after uninstalling ${removal.cleanup.packageName}`,
        error,
      );
    }
    try {
      await relinkOpenClawPeerDependenciesInManagedNpmRoot({
        npmRoot: removal.cleanup.npmRoot,
        logger: {
          warn: (message) => warnings.push(message),
        },
        beforePersistentApply: assertPersistentApply,
      });
    } catch (error) {
      warn(
        `Failed to repair managed npm peer links after uninstalling ${removal.cleanup.packageName}`,
        error,
      );
    }
  }
  if (!isOwnedNpmRemoval(removal) && pathMayExistSync(removal.target)) {
    return { directoryRemoved: false, warnings: [...warnings, ownershipWarning] };
  }
  assertPersistentApply();
  try {
    const target = path.resolve(removal.target);
    const directory = await root(path.dirname(target));
    await directory.remove(`.${path.sep}${path.basename(target)}`, {
      recursive: true,
      force: true,
      maxEntries: Infinity,
      maxDepth: Infinity,
      assertBeforeMutation: assertPersistentApply,
    });
  } catch (error) {
    rethrowAuthorityFailure?.();
    if (!isMissingPathError(error)) {
      return {
        directoryRemoved: false,
        warnings: [
          ...warnings,
          `Failed to remove plugin directory ${removal.target}: ${formatErrorMessage(error)}`,
        ],
      };
    }
  }
  if (removal.cleanup?.kind === "git") {
    assertPersistentApply();
    try {
      await fs.rmdir(removal.cleanup.parentDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") {
        warn(
          `Failed to remove empty git plugin install parent ${removal.cleanup.parentDir}`,
          error,
        );
      }
    }
  }
  return { directoryRemoved: existed, warnings };
}

export async function applyPluginUninstallDirectoryRemoval(
  removal: PluginUninstallDirectoryRemoval | null,
  beforePersistentApply?: () => void,
): Promise<{
  directoryRemoved: boolean;
  warnings: string[];
  failedAdditionalTargets?: string[];
}> {
  const primary = await applySinglePluginUninstallDirectoryRemoval(removal, beforePersistentApply);
  if (
    !removal?.additionalTargets?.length &&
    !removal?.retainedTargets?.length &&
    !removal?.warnings?.length &&
    !removal?.inspectionFailedTargets?.length
  ) {
    return primary;
  }
  const warnings = [...primary.warnings, ...(removal.warnings ?? [])];
  const failedAdditionalTargets: string[] = [...(removal.inspectionFailedTargets ?? [])];
  let directoryRemoved = primary.directoryRemoved;
  if (removal.cleanup?.kind === "npm") {
    // Snapshot: the mutation guard replans and may splice targets out of
    // removal.additionalTargets while cleanup runs; iterating the live
    // array could skip the next leftover.
    for (const target of [...(removal.additionalTargets ?? [])]) {
      const packageDir = path.join(
        target,
        "node_modules",
        ...removal.cleanup.packageName.split("/"),
      );
      beforePersistentApply?.();
      if (!removal.additionalTargets?.includes(target)) {
        if (!removal.retainedTargets?.includes(target)) {
          warnings.push(
            `Retained leftover plugin directory ${target}: it is still referenced or marked to keep its files, so cleanup must wait until that reference is removed.`,
          );
        }
        continue;
      }
      if (hasRetainedManagedNpmInstallMarker(packageDir)) {
        warnings.push(
          `Retained leftover plugin directory ${target}: it is still referenced or marked to keep its files, so cleanup must wait until that reference is removed.`,
        );
        continue;
      }
      const sibling = await applySinglePluginUninstallDirectoryRemoval(
        {
          target,
          cleanup: {
            kind: "npm",
            npmRoot: target,
            packageName: removal.cleanup.packageName,
            rootKind: "isolated-project",
          },
        },
        () => {
          beforePersistentApply?.();
          if (!removal.additionalTargets?.includes(target)) {
            throw new Error(
              `Leftover plugin directory became referenced during cleanup: ${target}. Remove the reference and retry.`,
            );
          }
        },
      );
      warnings.push(...sibling.warnings);
      directoryRemoved = directoryRemoved || sibling.directoryRemoved;
      if (pathMayExistSync(target)) {
        failedAdditionalTargets.push(target);
      }
    }
  }
  for (const target of removal.retainedTargets ?? []) {
    warnings.push(
      `Retained leftover plugin directory ${target}: it is still referenced or marked to keep its files, so cleanup must wait until that reference is removed.`,
    );
  }
  return {
    directoryRemoved,
    warnings,
    ...(failedAdditionalTargets.length ? { failedAdditionalTargets } : {}),
  };
}
