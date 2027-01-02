import fs from "node:fs";
import path from "node:path";
import { isAcpRuntimeSpawnAvailable } from "../../acp/runtime/availability.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isMissingPathError } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { shouldRejectHardlinkedPluginFiles } from "../../plugins/hardlink-policy.js";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.js";
import {
  pluginCacheExistsSync,
  pluginCacheLstatSync,
  pluginCacheRealpathSync,
  readPluginCacheDirectory,
} from "../../plugins/plugin-cache-files.js";
import { getPluginMetadataSnapshotCache, withPluginCache } from "../../plugins/plugin-cache.js";
import { registerPluginMetadataProcessMemoLifecycleClear } from "../../plugins/plugin-metadata-lifecycle.js";
import { resolvePluginMetadataSnapshotRequiredRuntime } from "../../plugins/plugin-metadata-snapshot-required.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { iteratePluginRootContributions } from "../../plugins/plugin-root-contributions.js";
import { isPathInside } from "../../security/scan-paths.js";
import { isArtifactPreservingStateRead } from "../../state/artifact-preserving-state-reads.js";
import type { PluginSkillRoot, ResolvedPluginSkillRoot } from "./plugin-skill-root.js";
import { resolvePluginSkillsDir } from "./skill-paths.js";
import { loadSkillRootRecords, selectPluginEntries } from "./skill-root-loader.js";

const log = createSubsystemLogger("skills");

export type PluginSkillContribution = Pick<
  PluginManifestRecord,
  "id" | "origin" | "rootDir" | "bundleFormat"
> & { roots: string[] };

let lastDefaultPluginSkillsPublication: {
  directory: string;
  targets: ReadonlyMap<string, string>;
} | null = null;

registerPluginMetadataProcessMemoLifecycleClear(() => {
  lastDefaultPluginSkillsPublication = null;
});

export function resolvePluginSkillRoots(params: {
  workspaceDir: string | undefined;
  config?: OpenClawConfig;
  watchedSkillRoots?: Set<string>;
  reportedMissingRoots?: Set<string>;
  pluginSkillsDir?: string;
  acpRuntimeAvailable?: boolean;
}): ResolvedPluginSkillRoot[] {
  const workspaceDir = (params.workspaceDir ?? "").trim();
  if (!workspaceDir || params.config?.plugins?.enabled === false) {
    publishPluginSkills([], params.pluginSkillsDir);
    return [];
  }
  const metadataSnapshot = resolvePluginMetadataSnapshotRequiredRuntime({
    workspaceDir,
    config: params.config,
    env: process.env,
  });
  return resolvePluginSkillRootsFromMetadata({ ...params, metadataSnapshot });
}

export function resolvePluginSkillRootsFromMetadata(params: {
  workspaceDir: string | undefined;
  config?: OpenClawConfig;
  watchedSkillRoots?: Set<string>;
  reportedMissingRoots?: Set<string>;
  pluginSkillsDir?: string;
  metadataSnapshot: PluginMetadataSnapshot;
  acpRuntimeAvailable?: boolean;
}): ResolvedPluginSkillRoot[] {
  return withPluginCache(getPluginMetadataSnapshotCache(params.metadataSnapshot), () =>
    resolvePluginSkillRootsInOwner(params),
  );
}

function resolvePluginSkillRootsInOwner(
  params: Parameters<typeof resolvePluginSkillRootsFromMetadata>[0],
): ResolvedPluginSkillRoot[] {
  const workspaceDir = (params.workspaceDir ?? "").trim();
  if (!workspaceDir) {
    publishPluginSkills([], params.pluginSkillsDir);
    return [];
  }
  return resolvePluginSkillRootsFromContributions({
    contributions: capturePluginSkillContributions(params),
    pluginSkillsDir: params.pluginSkillsDir,
    watchedSkillRoots: params.watchedSkillRoots,
    reportedMissingRoots: params.reportedMissingRoots,
  });
}

export function capturePluginSkillContributions(params: {
  config?: OpenClawConfig;
  metadataSnapshot: PluginMetadataSnapshot;
  acpRuntimeAvailable?: boolean;
}): PluginSkillContribution[] {
  const config = params.config ?? {};
  const acpRuntimeAvailable = params.acpRuntimeAvailable ?? isAcpRuntimeSpawnAvailable({ config });
  return [
    ...iteratePluginRootContributions({
      metadataSnapshot: params.metadataSnapshot,
      config,
      contribution: "skills",
      isAvailable: (candidate) => acpRuntimeAvailable || candidate.id !== "acpx",
    }),
  ].map(({ record, roots }) => ({
    id: record.id,
    origin: record.origin,
    rootDir: record.rootDir,
    bundleFormat: record.bundleFormat,
    roots,
  }));
}

export function capturePluginAgentSkillsDirs(params: {
  config?: OpenClawConfig;
  metadataSnapshot: PluginMetadataSnapshot;
}): { dirName: string; pluginId?: string; otherOwnerDirNames?: string[] }[] {
  const contributions = iteratePluginRootContributions({
    metadataSnapshot: params.metadataSnapshot,
    config: params.config ?? {},
    contribution: "agentSkillsDir",
  });
  const activeDirs = new Set([...contributions].flatMap(({ roots }) => roots));
  const owners = new Map<string, string | undefined>();
  for (const record of params.metadataSnapshot.manifestRegistry.plugins) {
    const dirName = record.agentSkillsDir;
    if (!dirName) {
      continue;
    }
    if (!owners.has(dirName)) {
      owners.set(dirName, record.id);
    } else if (owners.get(dirName) !== record.id) {
      owners.set(dirName, undefined);
    }
  }
  const otherOwnerDirNames = [...owners.keys()].filter((dirName) => !activeDirs.has(dirName));
  return [...activeDirs].map((dirName) => {
    const entry: ReturnType<typeof capturePluginAgentSkillsDirs>[number] = {
      dirName,
      pluginId: owners.get(dirName),
    };
    if (entry.pluginId === "skill-workshop" && otherOwnerDirNames.length) {
      entry.otherOwnerDirNames = otherOwnerDirNames;
    }
    return entry;
  });
}

export function resolvePluginAgentSkillsDirs(params: {
  workspaceDir: string | undefined;
  config?: OpenClawConfig;
}): ReturnType<typeof capturePluginAgentSkillsDirs> {
  const workspaceDir = (params.workspaceDir ?? "").trim();
  if (!workspaceDir || params.config?.plugins?.enabled === false) {
    return [];
  }
  return capturePluginAgentSkillsDirs({
    config: params.config,
    metadataSnapshot: resolvePluginMetadataSnapshotRequiredRuntime({
      workspaceDir,
      config: params.config,
      env: process.env,
    }),
  });
}

export function resolvePluginSkillRootsFromContributions(params: {
  contributions: readonly PluginSkillContribution[];
  pluginSkillsDir?: string;
  watchedSkillRoots?: Set<string>;
  reportedMissingRoots?: Set<string>;
}): ResolvedPluginSkillRoot[] {
  const seen = new Set<string>();
  const resolved: ResolvedPluginSkillRoot[] = [];

  for (const record of params.contributions) {
    for (const root of resolveDeclaredPluginSkillRoots(
      record,
      record.roots,
      params.watchedSkillRoots,
      params.reportedMissingRoots,
    )) {
      const targets: ResolvedPluginSkillRoot[] =
        record.bundleFormat === "agent"
          ? listSkillChildDirectories(root.dir)
              .filter((child) => isAgentPluginSkillChild(root.dir, child.path))
              .map((child) => ({
                dir: child.path,
                rejectHardlinks: root.rejectHardlinks,
                terminal: true,
              }))
          : [root];
      for (const target of targets) {
        if (!seen.has(target.dir)) {
          seen.add(target.dir);
          resolved.push(target);
        }
      }
    }
  }

  publishPluginSkills(resolved, params.pluginSkillsDir);

  return resolved;
}

function isPluginSkillPathInside(rootDir: string, candidate: string): boolean {
  if (!isPathInside(rootDir, candidate)) {
    return false;
  }
  const rootRealPath = pluginCacheRealpathSync(rootDir);
  const candidateRealPath = pluginCacheRealpathSync(candidate);
  return Boolean(
    rootRealPath && candidateRealPath && isPathInside(rootRealPath, candidateRealPath),
  );
}

function isMissingPluginSkillPathInside(rootDir: string, candidate: string): boolean {
  if (!isPathInside(rootDir, candidate)) {
    return false;
  }
  let ancestor = path.dirname(candidate);
  while (!pluginCacheExistsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) {
      return false;
    }
    ancestor = parent;
  }
  return isPluginSkillPathInside(rootDir, ancestor);
}

function* resolveDeclaredPluginSkillRoots(
  record: Pick<PluginSkillContribution, "id" | "origin" | "rootDir" | "bundleFormat">,
  roots: readonly string[],
  watchedRoots?: Set<string>,
  reportedMissingRoots?: Set<string>,
): Generator<PluginSkillRoot> {
  const rejectHardlinks = shouldRejectHardlinkedPluginFiles(record);
  for (const raw of roots) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const candidate = path.resolve(record.rootDir, trimmed);
    if (!pluginCacheExistsSync(candidate)) {
      const message = `plugin skill path not found (${record.id}): ${candidate}`;
      if (!reportedMissingRoots?.has(message)) {
        reportedMissingRoots?.add(message);
        log.warn(message);
      }
      if (watchedRoots && isMissingPluginSkillPathInside(record.rootDir, candidate)) {
        watchedRoots.add(candidate);
      }
      continue;
    }
    if (!isPluginSkillPathInside(record.rootDir, candidate)) {
      log.warn(`plugin skill path escapes plugin root (${record.id}): ${candidate}`);
      continue;
    }
    watchedRoots?.add(candidate);
    yield {
      dir: candidate,
      rejectHardlinks,
      ...(record.bundleFormat === "claude" && candidate === path.join(record.rootDir, "agents")
        ? { markdownFiles: true }
        : {}),
    };
  }
}

type PluginSkillManifest = Pick<
  PluginManifestRecord,
  "id" | "origin" | "rootDir" | "skills" | "bundleFormat"
>;

function resolvePluginSkillRecords(record: PluginSkillManifest, config?: OpenClawConfig) {
  const records: Parameters<typeof selectPluginEntries>[0] = [];
  for (const [index, root] of [
    ...resolveDeclaredPluginSkillRoots(record, record.skills),
  ].entries()) {
    for (const loaded of loadSkillRootRecords({
      ...root,
      source: record.origin === "bundled" ? "bundled" : "plugin",
      mode: "audit",
      ...(record.bundleFormat === "agent"
        ? { config, acceptDirectChild: isAgentPluginSkillChild }
        : {}),
    })) {
      records.push({
        dir: loaded.skill.baseDir || path.dirname(loaded.skill.filePath),
        filePath: loaded.skill.filePath,
        sourceOrder: -index,
        published: false,
        discoveryIndex: records.length,
        linkName: loaded.skill.baseDir ? path.basename(loaded.skill.baseDir) : undefined,
        entry: loaded,
      });
    }
  }
  const selected = new Set(selectPluginEntries(records).map((entry) => entry.skill.filePath));
  return [
    ...new Map(
      records.flatMap((file) =>
        "entry" in file && selected.has(file.filePath)
          ? [[file.filePath, file.entry] as const]
          : [],
      ),
    ).values(),
  ];
}

export function resolvePluginSkillDetails(
  record: PluginSkillManifest,
  config?: OpenClawConfig,
): Array<{ name: string; description?: string }> {
  return [
    ...new Map(
      resolvePluginSkillRecords(record, config).map(({ skill }) => [
        skill.name,
        {
          name: skill.name,
          ...(skill.description ? { description: skill.description } : {}),
        },
      ]),
    ).values(),
  ].toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function readPluginSkill(
  record: PluginSkillManifest & Pick<PluginManifestRecord, "version">,
  name: string,
  selection?: { path?: string; version?: string; config?: OpenClawConfig },
) {
  if (selection?.version !== undefined && selection.version !== record.version) {
    throw new Error("Installed plugin version changed. Reopen the skill preview.");
  }
  const matches = resolvePluginSkillRecords(record, selection?.config).filter(
    ({ skill }) => skill.name === name,
  );
  if (matches.length !== 1) {
    throw new Error(matches.length ? "Plugin skill name is ambiguous." : "Plugin skill not found.");
  }
  const pluginRoot = pluginCacheRealpathSync(record.rootDir);
  if (!pluginRoot) {
    throw new Error("Installed plugin root not found.");
  }
  const { skill } = matches[0]!;
  if (!skill.baseDir && typeof skill.readContent === "string") {
    const entryPath = path.basename(skill.filePath);
    if (selection?.path !== undefined && selection.path !== entryPath) {
      throw new Error("Plugin skill file not found.");
    }
    return {
      name,
      rootPath:
        path.relative(pluginRoot, path.dirname(skill.filePath)).split(path.sep).join("/") || ".",
      entryPath,
      files: [
        {
          path: entryPath,
          sizeBytes: Buffer.byteLength(skill.readContent),
          status: "ready" as const,
          content: skill.readContent,
        },
      ],
      directories: [],
      inventoryComplete: true,
      ...(record.version ? { version: record.version } : {}),
    };
  }
  const { readPluginSkillBundle } = await import("./plugin-skill-bundle.js");
  const result = await readPluginSkillBundle({
    pluginRoot,
    rootPath: path.relative(pluginRoot, matches[0]!.skill.baseDir).split(path.sep).join("/") || ".",
    name,
    rejectHardlinks: shouldRejectHardlinkedPluginFiles(record),
    path: selection?.path,
  });
  return { ...result, ...(record.version ? { version: record.version } : {}) };
}

function listSkillChildDirectories(dir: string): Array<{ name: string; path: string }> {
  try {
    return readPluginCacheDirectory(dir)
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, path: path.join(dir, entry.name) }));
  } catch {
    return [];
  }
}

function isAgentPluginSkillChild(rootDir: string, skillDir: string): boolean {
  if (hasPublishableSkillFile({ skillDir, rootDir })) {
    return true;
  }
  log.warn(`agent plugin skill skipped because SKILL.md is missing or invalid: ${skillDir}`);
  return false;
}

function collectSkillTargets(root: ResolvedPluginSkillRoot, targets: Map<string, string>): void {
  const dir = root.dir;
  const candidates = hasPublishableSkillFile({ skillDir: dir, rootDir: dir })
    ? [{ name: path.basename(dir), path: dir }]
    : listSkillChildDirectories(dir).filter((entry) =>
        hasPublishableSkillFile({ skillDir: entry.path, rootDir: dir }),
      );
  for (const entry of candidates) {
    const existing = targets.get(entry.name);
    if (existing) {
      if (!isArtifactPreservingStateRead()) {
        log.warn(
          `plugin skill name collision: "${entry.name}" resolves to both ${existing} and ${entry.path}; ` +
            `only the first will be published`,
        );
      }
      continue;
    }
    targets.set(entry.name, entry.path);
    (root.linkTargets ??= []).push(entry.path);
  }
}

function hasPublishableSkillFile(params: { skillDir: string; rootDir: string }): boolean {
  const skillMd = path.join(params.skillDir, "SKILL.md");
  const skillMdStat = pluginCacheLstatSync(skillMd);
  if (!skillMdStat) {
    return false;
  }
  if (!skillMdStat.isFile() || skillMdStat.isSymbolicLink()) {
    log.warn(`plugin skill SKILL.md is not a regular file: ${skillMd}`);
    return false;
  }
  if (!isPluginSkillPathInside(params.rootDir, skillMd)) {
    log.warn(`plugin skill SKILL.md escapes declared skill root: ${skillMd}`);
    return false;
  }
  return true;
}

function publishPluginSkills(skillRoots: ResolvedPluginSkillRoot[], directory?: string): void {
  const pluginSkillsDir = directory ?? resolvePluginSkillsDir();
  const managedTargets = new Map<string, string>();

  for (const root of skillRoots) {
    collectSkillTargets(root, managedTargets);
  }

  if (isArtifactPreservingStateRead()) {
    return;
  }

  if (
    directory === undefined &&
    lastDefaultPluginSkillsPublication?.directory === pluginSkillsDir &&
    lastDefaultPluginSkillsPublication.targets.size === managedTargets.size &&
    [...managedTargets].every(
      ([name, target]) => lastDefaultPluginSkillsPublication?.targets.get(name) === target,
    )
  ) {
    return;
  }

  for (const [name, target] of managedTargets) {
    const linkPath = path.join(pluginSkillsDir, name);
    try {
      fs.mkdirSync(pluginSkillsDir, { recursive: true });
    } catch {}
    try {
      const existingEntry = fs.lstatSync(linkPath);
      if (existingEntry.isSymbolicLink()) {
        const existingTarget = fs.readlinkSync(linkPath);
        if (existingTarget === target) {
          continue;
        }
        removeGeneratedPluginSkillEntry(linkPath);
      } else if (isGeneratedPluginSkillEntry(existingEntry)) {
        removeGeneratedPluginSkillEntry(linkPath);
      } else {
        log.warn(`plugin skill entry is not a generated symlink: ${linkPath}`);
        continue;
      }
    } catch (err) {
      if (!isMissingPathError(err)) {
        log.warn(`failed to inspect plugin skill symlink "${linkPath}": ${String(err)}`);
        continue;
      }
    }
    try {
      fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      log.warn(`failed to create plugin skill symlink "${linkPath}" → "${target}": ${String(err)}`);
    }
  }

  let existingEntries: fs.Dirent[];
  try {
    existingEntries = fs.readdirSync(pluginSkillsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of existingEntries) {
    if (!isGeneratedPluginSkillEntry(entry)) {
      continue;
    }
    if (managedTargets.has(entry.name)) {
      continue;
    }
    const linkPath = path.join(pluginSkillsDir, entry.name);
    removeGeneratedPluginSkillEntry(linkPath);
  }
  if (directory === undefined) {
    lastDefaultPluginSkillsPublication = { directory: pluginSkillsDir, targets: managedTargets };
  }
}

function isGeneratedPluginSkillEntry(
  entry: Pick<fs.Dirent, "isDirectory" | "isSymbolicLink">,
): boolean {
  return entry.isSymbolicLink() || (process.platform === "win32" && entry.isDirectory());
}

function removeGeneratedPluginSkillEntry(linkPath: string): void {
  try {
    const entry = fs.lstatSync(linkPath);
    if (entry.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
      return;
    }
  } catch (err) {
    if (isMissingPathError(err)) {
      return;
    }
  }
  try {
    fs.rmSync(linkPath, { recursive: true, force: true });
  } catch {}
}
