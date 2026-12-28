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
import {
  isArtifactPreservingStateRead,
  withArtifactPreservingStateReads,
} from "../../state/artifact-preserving-state-reads.js";
import {
  resolvePluginSkillSourceRoots,
  type PluginSkillPublication,
  type PluginSkillRoot,
  type ResolvedPluginSkillRoot,
} from "./plugin-skill-root.js";
import { resolvePluginSkillsDir } from "./skill-paths.js";
import { mergeSkillRecords, shouldKeepDirectorySkill } from "./skill-precedence.js";
import { loadSkillRootRecords, loadWorkspaceSkillSourceEntries } from "./skill-root-loader.js";

const log = createSubsystemLogger("skills");

export type PluginSkillContribution = Pick<
  PluginManifestRecord,
  "id" | "origin" | "rootDir" | "bundleFormat" | "bundleAgentRoots"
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
  agentSkillContainers?: Set<string>;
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
  agentSkillContainers?: Set<string>;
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
    agentSkillContainers: params.agentSkillContainers,
  });
}

export function capturePluginSkillContributions(params: {
  config?: OpenClawConfig;
  metadataSnapshot: Pick<PluginMetadataSnapshot, "manifestRegistry" | "normalizePluginId">;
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
    bundleAgentRoots: record.bundleAgentRoots,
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
  agentSkillContainers?: Set<string>;
  onRoot?: (root: ResolvedPluginSkillRoot, contribution: PluginSkillContribution) => void;
}): ResolvedPluginSkillRoot[] {
  const seen = new Set<string>();
  const resolved: ResolvedPluginSkillRoot[] = [];

  for (const record of params.contributions) {
    for (const root of resolveDeclaredPluginSkillRoots(record, record.roots)) {
      if (record.bundleFormat === "agent") {
        params.agentSkillContainers?.add(root.dir);
      }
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
          params.onRoot?.(target, record);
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

function* resolveDeclaredPluginSkillRoots(
  record: Pick<PluginSkillContribution, "id" | "origin" | "rootDir" | "bundleAgentRoots">,
  roots: readonly string[],
): Generator<PluginSkillRoot> {
  const rejectHardlinks = shouldRejectHardlinkedPluginFiles(record);
  const markdownRoots = new Set(
    (record.bundleAgentRoots ?? []).map((root) => path.resolve(record.rootDir, root)),
  );
  for (const raw of roots) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const candidate = path.resolve(record.rootDir, trimmed);
    if (!pluginCacheExistsSync(candidate)) {
      log.warn(`plugin skill path not found (${record.id}): ${candidate}`);
      continue;
    }
    if (!isPluginSkillPathInside(record.rootDir, candidate)) {
      log.warn(`plugin skill path escapes plugin root (${record.id}): ${candidate}`);
      continue;
    }
    yield {
      dir: candidate,
      rejectHardlinks,
      ...(markdownRoots.has(candidate) ? { markdown: true } : {}),
    };
  }
}

type PluginSkillManifest = Pick<
  PluginManifestRecord,
  "id" | "origin" | "rootDir" | "skills" | "bundleFormat" | "bundleAgentRoots"
>;

type PluginSkillMetadata = Pick<PluginMetadataSnapshot, "manifestRegistry" | "normalizePluginId">;

function resolveConfiguredPluginSkillRecords(
  record: PluginSkillManifest,
  config: OpenClawConfig | undefined,
  metadataSnapshot: PluginSkillMetadata | undefined,
) {
  if (!metadataSnapshot || config?.plugins?.enabled === false) {
    return [];
  }
  return withArtifactPreservingStateReads(() => {
    const contributions = capturePluginSkillContributions({ config, metadataSnapshot });
    const contribution = contributions.find(
      (candidate) =>
        candidate.id === record.id &&
        path.resolve(candidate.rootDir) === path.resolve(record.rootDir),
    );
    if (!contribution) {
      return [];
    }
    const pluginSkillsDir = resolvePluginSkillsDir();
    const ownedRoots = new Set<ResolvedPluginSkillRoot>();
    const pluginSkillRoots = resolvePluginSkillRootsFromContributions({
      contributions,
      pluginSkillsDir,
      onRoot(root, owner) {
        if (owner === contribution) {
          ownedRoots.add(root);
        }
      },
    });
    const sourceRoots = resolvePluginSkillSourceRoots(pluginSkillRoots);
    const ownedOrders = new Set(
      sourceRoots.flatMap((root, index) =>
        ownedRoots.has(pluginSkillRoots[index]!) && root.order !== undefined ? [root.order] : [],
      ),
    );
    const ownRoots = [...ownedRoots].flatMap((root) => {
      const realPath = pluginCacheRealpathSync(root.dir);
      return realPath ? [realPath] : [];
    });
    const selected = mergeSkillRecords(
      loadWorkspaceSkillSourceEntries(
        {
          workspaceDir: record.rootDir,
          managedSkillsDir: record.rootDir,
          pluginSkillsDir,
          pluginSkillRoots,
          roots: sourceRoots,
        },
        config,
        undefined,
        projectPluginSkillPublication(pluginSkillRoots, pluginSkillsDir),
      ),
      record.rootDir,
      false,
    );
    return selected.filter((entry) => {
      if (entry.sourceOrder === undefined || !ownedOrders.has(entry.sourceOrder)) {
        return false;
      }
      const baseDir = entry.syncSourceDir ?? pluginCacheRealpathSync(entry.skill.baseDir);
      if (!baseDir) {
        throw new Error("Configured plugin skill root not found.");
      }
      const filePath = path.join(baseDir, path.relative(entry.skill.baseDir, entry.skill.filePath));
      return ownRoots.some((root) => isPathInside(root, filePath));
    });
  });
}

function resolvePluginSkillRecords(
  record: PluginSkillManifest,
  config?: OpenClawConfig,
  requestedName?: string,
  metadataSnapshot?: PluginSkillMetadata,
) {
  const records = new Map<string, ReturnType<typeof loadSkillRootRecords>[number]>();
  const declaredRoots = [...resolveDeclaredPluginSkillRoots(record, record.skills)];
  const roots: ReturnType<typeof loadSkillRootRecords>[] = [];
  for (const root of declaredRoots) {
    const loadedRecords = loadSkillRootRecords({
      ...root,
      source: record.origin === "bundled" ? "bundled" : "plugin",
      mode: "audit",
      config,
      ...(record.bundleFormat === "agent" ? { acceptDirectChild: isAgentPluginSkillChild } : {}),
    });
    roots.push(loadedRecords);
    for (const loaded of loadedRecords) {
      if (!shouldKeepDirectorySkill(records.get(loaded.skill.filePath), loaded)) {
        records.set(loaded.skill.filePath, loaded);
      }
    }
  }
  const candidates = [...records.values()];
  const nameCounts = new Map<string, number>();
  for (const { skill } of candidates) {
    nameCounts.set(skill.name, (nameCounts.get(skill.name) ?? 0) + 1);
  }
  const configured =
    config?.skills?.limits && declaredRoots.some(({ markdown }) => markdown)
      ? resolveConfiguredPluginSkillRecords(record, config, metadataSnapshot)
      : undefined;
  const flatNames = new Set(
    [
      ...candidates.filter(
        ({ skill }) =>
          skill.resourceScope === "file" &&
          (configured !== undefined || nameCounts.get(skill.name)! > 1),
      ),
      ...(configured ?? []),
    ].map(({ skill }) => skill.name),
  );
  if (!flatNames.size) {
    return candidates;
  }
  const directoryNames = new Set<string>();
  for (const { skill } of candidates) {
    if (skill.resourceScope !== "file") {
      if (directoryNames.has(skill.name)) {
        flatNames.delete(skill.name);
      }
      directoryNames.add(skill.name);
    }
  }
  if (requestedName !== undefined) {
    if (!flatNames.has(requestedName)) {
      return candidates;
    }
    flatNames.clear();
    flatNames.add(requestedName);
  }
  if (!flatNames.size) {
    return candidates;
  }
  const selected = new Map(
    mergeSkillRecords(
      roots
        .toReversed()
        .flat()
        .filter((loaded) => {
          const retained = records.get(loaded.skill.filePath);
          return (
            flatNames.has(loaded.skill.name) &&
            retained?.skill.name === loaded.skill.name &&
            retained?.skill.resourceScope === loaded.skill.resourceScope
          );
        }),
      record.rootDir,
      false,
    ).map(({ skill }) => [skill.name, records.get(skill.filePath)!]),
  );
  const pluginRoot = pluginCacheRealpathSync(record.rootDir);
  if (!pluginRoot) {
    throw new Error("Installed plugin root not found.");
  }
  for (const entry of configured ??
    resolveConfiguredPluginSkillRecords(record, config, metadataSnapshot)) {
    if (!flatNames.has(entry.skill.name)) {
      continue;
    }
    const baseDir = entry.syncSourceDir ?? pluginCacheRealpathSync(entry.skill.baseDir);
    if (!baseDir) {
      throw new Error("Installed plugin skill root not found.");
    }
    const filePath = path.join(baseDir, path.relative(entry.skill.baseDir, entry.skill.filePath));
    if (!isPluginSkillPathInside(pluginRoot, filePath)) {
      throw new Error("Plugin skill path escapes installed plugin root.");
    }
    const loaded = {
      ...entry,
      skill: {
        ...entry.skill,
        source: record.origin === "bundled" ? "bundled" : "plugin",
        baseDir,
        filePath,
        sourceInfo: entry.skill.sourceInfo
          ? { ...entry.skill.sourceInfo, path: filePath, baseDir }
          : entry.skill.sourceInfo,
      },
    };
    const audited = records.get(filePath);
    selected.set(entry.skill.name, shouldKeepDirectorySkill(audited, loaded) ? audited! : loaded);
  }
  const resolved = new Map(
    candidates
      .filter(({ skill }) => !flatNames.has(skill.name))
      .map((entry) => [entry.skill.filePath, entry]),
  );
  for (const loaded of selected.values()) {
    if (!shouldKeepDirectorySkill(resolved.get(loaded.skill.filePath), loaded)) {
      resolved.set(loaded.skill.filePath, loaded);
    }
  }
  return [...resolved.values()];
}

export function resolvePluginSkillDetails(
  record: PluginSkillManifest,
  config?: OpenClawConfig,
  metadataSnapshot?: PluginSkillMetadata,
): Array<{ name: string; description?: string }> {
  return [
    ...new Map(
      resolvePluginSkillRecords(record, config, undefined, metadataSnapshot).map(({ skill }) => [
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
  selection?: {
    path?: string;
    version?: string;
    config?: OpenClawConfig;
    metadataSnapshot?: PluginSkillMetadata;
  },
) {
  if (selection?.version !== undefined && selection.version !== record.version) {
    throw new Error("Installed plugin version changed. Reopen the skill preview.");
  }
  const matches = resolvePluginSkillRecords(
    record,
    selection?.config,
    name,
    selection?.metadataSnapshot,
  ).filter(({ skill }) => skill.name === name);
  if (matches.length !== 1) {
    throw new Error(matches.length ? "Plugin skill name is ambiguous." : "Plugin skill not found.");
  }
  const pluginRoot = pluginCacheRealpathSync(record.rootDir);
  if (!pluginRoot) {
    throw new Error("Installed plugin root not found.");
  }
  const { readPluginSkillBundle } = await import("./plugin-skill-bundle.js");
  const result = await readPluginSkillBundle({
    pluginRoot,
    rootPath: path.relative(pluginRoot, matches[0]!.skill.baseDir).split(path.sep).join("/") || ".",
    name,
    entryPath: path.basename(matches[0]!.skill.filePath),
    instructionOnly: matches[0]!.skill.resourceScope === "file",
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

function projectPluginSkillPublication(
  skillRoots: readonly ResolvedPluginSkillRoot[],
  directory: string,
): PluginSkillPublication {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
  const existing = new Map(entries.map((entry) => [entry.name, entry]));
  const publication = new Map<string, { directory: boolean; target?: string }>();
  for (const entry of entries) {
    if (!isGeneratedPluginSkillEntry(entry)) {
      publication.set(entry.name, { directory: entry.isDirectory() });
    }
  }
  for (const root of skillRoots) {
    for (const target of root.linkTargets ?? []) {
      const name = path.basename(target);
      const slot = existing.get(name);
      if (!slot || isGeneratedPluginSkillEntry(slot)) {
        publication.set(name, { directory: true, target });
      }
    }
  }
  return publication;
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
