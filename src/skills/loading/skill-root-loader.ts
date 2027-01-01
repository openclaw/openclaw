import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { shouldRejectHardlinkedPluginFiles } from "../../plugins/hardlink-policy.js";
import type { SkillEntry } from "../types.js";
import {
  loadSingleSkillDirectory,
  isDirectorySkillInstruction,
  type LoadedLocalSkill,
  type LocalSkillLoadDiagnostic,
} from "./local-loader.js";
import { comparePluginSkillDirNames, type ResolvedPluginSkillRoot } from "./plugin-skill-root.js";
import {
  createSkillEntry,
  readSkillSourceInstall,
  type SkillSourceInstall,
} from "./skill-entry-metadata.js";
import { compactSkillPath } from "./skill-paths.js";
import {
  canonicalSkillDirForSource,
  discoverPluginSkills,
  discoverSkillCandidates,
  resolveSkillDiscoveryLimits,
  type CandidateSkillDir,
} from "./skill-root-discovery.js";
import { resolveSkillTelemetrySourceValue } from "./source.js";
import { resolveAllowedSkillSymlinkTargetRealPaths, tryRealpath } from "./symlink-targets.js";
import { resolveWorkspaceSkillDirectories } from "./workspace-skill-roots.js";
import type {
  WorkspaceSkillSourcePlan,
  WorkspaceSkillSources,
} from "./workspace-skill-sources.types.js";

const skillsLogger = createSubsystemLogger("skills");

type LoadedSkillRecord = Pick<LoadedLocalSkill, "skill" | "frontmatter"> & {
  sourceInstall?: SkillSourceInstall;
  syncSourceDir?: string;
  syncDirName?: string;
};

type SourceEntry = WorkspaceSkillSources["entries"][number];
type DeferredRecord = LoadedSkillRecord & { entry?: SourceEntry };
type NameFilter = (name: string) => boolean;
type DeferredSkill = {
  dir: string;
  fileName?: string;
  sourceOrder?: number;
  read: (accept: NameFilter) => DeferredRecord | null;
};

type SkillSourceRead = {
  entries: (SourceEntry & { publishedTarget?: string })[];
  remaining?: DeferredSkill[];
  confirmedLinks?: ReadonlyMap<string, number>;
};

function deferSkill(
  dir: string,
  load: DeferredSkill["read"],
  sourceOrder?: number,
  fileName?: string,
): DeferredSkill {
  let record: DeferredRecord | null | undefined;
  let name: string | undefined;
  return {
    dir,
    fileName,
    sourceOrder,
    read(accept) {
      if (record !== undefined) {
        return record;
      }
      if (name !== undefined && !accept(name)) {
        return null;
      }
      let skipped = false;
      const result = load((declaredName) => {
        name = declaredName;
        skipped = !accept(declaredName);
        return !skipped;
      });
      if (!skipped) {
        record = result;
      }
      return result;
    },
  };
}

export type SkillSourceReadBatch = Map<string, SkillSourceRead>;

function readSource(
  batch: SkillSourceReadBatch | undefined,
  input: readonly unknown[],
  read: () => SkillSourceRead,
): SkillSourceRead {
  if (!batch) {
    return read();
  }
  const key = JSON.stringify(input);
  let result = batch.get(key);
  if (!result) {
    result = read();
    batch.set(key, result);
  }
  return result;
}

export function warnInvalidSkill(source: string, diagnostic: LocalSkillLoadDiagnostic): void {
  skillsLogger.warn("Skipping invalid skill.", {
    source,
    filePath: diagnostic.path,
    error: diagnostic.message,
    consoleMessage:
      `Skipping invalid skill: file=${compactSkillPath(diagnostic.path)} ` +
      `error=${diagnostic.message}`,
  });
}

function loadContainedSkillRecord(
  params: Parameters<typeof loadSingleSkillDirectory>[0] & { canonicalSkillDir?: string },
): LoadedSkillRecord | null {
  const loaded = loadSingleSkillDirectory({
    ...params,
    onDiagnostic:
      params.onDiagnostic ?? ((diagnostic) => warnInvalidSkill(params.source, diagnostic)),
  });
  if (!loaded) {
    return null;
  }
  const sourceInstall = loaded.skill.baseDir ? readSkillSourceInstall(params.skillDir) : undefined;
  const record: LoadedSkillRecord = {
    skill: sourceInstall?.name
      ? { ...loaded.skill, name: sourceInstall.name, displayName: sourceInstall.name }
      : loaded.skill,
    frontmatter: loaded.frontmatter,
    sourceInstall,
  };
  if (!record.skill.baseDir || !params.canonicalSkillDir) {
    return record;
  }
  const originalBaseDir = path.resolve(record.skill.baseDir);
  const canonicalBaseDir = path.resolve(params.canonicalSkillDir);
  if (originalBaseDir === canonicalBaseDir) {
    return record;
  }
  const filePath = path.join(
    canonicalBaseDir,
    path.relative(originalBaseDir, record.skill.filePath),
  );
  return {
    ...record,
    syncSourceDir: canonicalBaseDir,
    syncDirName: path.basename(originalBaseDir),
    skill: {
      ...record.skill,
      filePath,
      baseDir: canonicalBaseDir,
      sourceInfo: record.skill.sourceInfo
        ? { ...record.skill.sourceInfo, path: filePath, baseDir: canonicalBaseDir }
        : record.skill.sourceInfo,
    },
  };
}

export function loadSkillRootRecords(
  params: {
    dir: string;
    source: string;
    pluginId?: string;
    worktree?: boolean;
    config?: OpenClawConfig;
    rejectHardlinks?: boolean;
    mode?: "audit";
    terminal?: true;
    markdownFiles?: boolean;
    acceptDirectChild?: Parameters<typeof discoverSkillCandidates>[0]["acceptDirectChild"];
    onDiagnostic?: (diagnostic: LocalSkillLoadDiagnostic) => void;
  },
  remaining?: DeferredSkill[],
): LoadedSkillRecord[] {
  const discoveryRoot = {
    path: path.resolve(params.dir),
    worktree:
      params.worktree ??
      isPathInside(
        params.config?.worktreeRoot ?? path.join(resolveStateDir(), "worktrees"),
        params.dir,
      ),
  };
  const limits = resolveSkillDiscoveryLimits(params.config);
  if (params.mode === "audit") {
    const defaults = resolveSkillDiscoveryLimits();
    limits.maxCandidatesPerRoot = Math.max(
      limits.maxCandidatesPerRoot,
      defaults.maxCandidatesPerRoot,
    );
    limits.maxSkillsLoadedPerSource = Math.max(
      limits.maxSkillsLoadedPerSource,
      defaults.maxSkillsLoadedPerSource,
    );
    limits.maxSkillFileBytes = defaults.maxSkillFileBytes;
  }
  const rejectHardlinks =
    params.rejectHardlinks ??
    shouldRejectHardlinkedPluginFiles({
      origin:
        resolveSkillTelemetrySourceValue(params.source) === "bundled" ? "bundled" : "workspace",
      rootDir: params.dir,
    });
  const allowedSymlinkTargetRealPaths = resolveAllowedSkillSymlinkTargetRealPaths(params.config);
  const unlimitedDirectSkills =
    params.source === "openclaw-workshop" && params.pluginId === "skill-workshop";
  const discovered = discoverSkillCandidates({
    dir: params.dir,
    source: params.source,
    limits,
    unlimitedDirectSkills,
    allowedSymlinkTargetRealPaths,
    terminal: params.terminal,
    markdownFiles: params.markdownFiles,
    acceptDirectChild: params.acceptDirectChild,
    onDiagnostic: params.onDiagnostic,
  });
  const maxSkillsLoadedPerSource = Math.max(0, limits.maxSkillsLoadedPerSource);
  const loadedSkills: LoadedSkillRecord[] = [];
  const isFlat = (candidate: CandidateSkillDir) =>
    params.markdownFiles === true &&
    candidate.fileName !== undefined &&
    !isDirectorySkillInstruction(candidate.fileName);
  const loadCandidate = (candidate: CandidateSkillDir, accept?: NameFilter) => {
    const record = loadContainedSkillRecord({
      skillDir: candidate.skillDir,
      fileName: candidate.fileName,
      rootRealPath: candidate.skillDirRealPath,
      readDir: candidate.skillDirRealPath,
      nameQuery: accept ? { stat: candidate.skillFileStat, accept } : undefined,
      source: params.source,
      maxBytes: limits.maxSkillFileBytes,
      canonicalSkillDir:
        params.mode === "audit"
          ? candidate.skillDirRealPath
          : canonicalSkillDirForSource(params.source, candidate.skillDirRealPath),
      rejectHardlinks,
      onDiagnostic: params.onDiagnostic,
    });
    if (record) {
      if (
        isFlat(candidate) &&
        (discovered.rootIsSkill || configuredRootLoaded) &&
        loadedSkills.some(({ skill }) => Boolean(skill.baseDir) && skill.name === record.skill.name)
      ) {
        return null;
      }
      if (
        candidate.fileName &&
        !isFlat(candidate) &&
        loadedSkills.some(
          ({ skill }) =>
            skill.name === record.skill.name ||
            (Boolean(skill.baseDir) && isPathInside(candidate.skillDir, skill.baseDir)),
        )
      ) {
        return null;
      }
      record.skill.discoveryRoot = discoveryRoot;
    }
    return record;
  };
  let configuredRootLoaded = false;
  if (discovered.configuredRootCandidate) {
    const rootRecord = loadCandidate(discovered.configuredRootCandidate);
    if (rootRecord) {
      if (!params.markdownFiles) {
        return [rootRecord];
      }
      loadedSkills.push(rootRecord);
      configuredRootLoaded = true;
    }
  }

  const additionalSkills: LoadedSkillRecord[] = [];
  for (const candidate of discovered.candidates) {
    if (configuredRootLoaded && !isFlat(candidate)) {
      continue;
    }
    const directSkill =
      unlimitedDirectSkills && path.dirname(candidate.skillDir) === discoveryRoot.path;
    if (
      params.mode !== "audit" &&
      !directSkill &&
      (!discovered.rootIsSkill || isFlat(candidate)) &&
      loadedSkills.length >= maxSkillsLoadedPerSource
    ) {
      if (!remaining) {
        if (unlimitedDirectSkills) {
          continue;
        }
        break;
      }
      remaining.push(
        deferSkill(
          candidate.skillDir,
          (accept) => loadCandidate(candidate, accept),
          undefined,
          candidate.fileName,
        ),
      );
      continue;
    }
    const record = loadCandidate(candidate);
    if (record) {
      if (
        params.mode !== "audit" &&
        directSkill &&
        (candidate.outsideCandidateLimit || loadedSkills.length >= maxSkillsLoadedPerSource)
      ) {
        additionalSkills.push(record);
      } else {
        loadedSkills.push(record);
      }
    }
  }
  return additionalSkills.length ? additionalSkills.concat(loadedSkills) : loadedSkills;
}

function loadPublishedPluginSkills(
  input: Omit<Parameters<typeof discoverPluginSkills>[0], "pluginSkillRoots"> & {
    pluginSkillRoots: readonly (ResolvedPluginSkillRoot & { sourceOrder: number })[];
    uncoveredTargets: string[];
  },
): SkillSourceRead {
  const publishers = new Map<string, { target: string; order: number }>();
  for (const root of input.pluginSkillRoots) {
    for (const target of root.linkTargets ?? []) {
      publishers.set(path.basename(target), { target, order: root.sourceOrder });
    }
  }
  const entries: SkillSourceRead["entries"] = [];
  const remaining: DeferredSkill[] = [];
  const confirmedLinks = new Map<string, number>();
  const uncovered = new Set(input.uncoveredTargets);
  const coveredTarget = (name: string, rankOnly: boolean) =>
    (rankOnly || entries.length >= input.limits.maxSkillsLoadedPerSource) && !uncovered.has(name)
      ? publishers.get(name)?.target
      : undefined;
  for (const candidate of discoverPluginSkills(input, coveredTarget)) {
    if ("coveredTarget" in candidate) {
      const publisher = publishers.get(path.basename(candidate.coveredTarget));
      if (publisher) {
        confirmedLinks.set(candidate.coveredTarget, publisher.order);
      }
      continue;
    }
    const dirName = path.basename(candidate.skillDir);
    const publisher = publishers.get(dirName);
    const published =
      publisher &&
      (publisher.target === candidate.skillDirRealPath ||
        tryRealpath(publisher.target) === candidate.skillDirRealPath)
        ? publisher
        : undefined;
    const sourceOrder = published?.order ?? -1;
    if (published && (!candidate.rejectHardlinks || candidate.skillFileStat.nlink === 1)) {
      confirmedLinks.set(published.target, sourceOrder);
    }
    if (candidate.rankOnly) {
      continue;
    }
    const read = (accept?: NameFilter): LoadedSkillRecord | null => {
      const record = loadContainedSkillRecord({
        skillDir: candidate.skillDir,
        rootRealPath: candidate.skillDirRealPath,
        nameQuery: accept ? { stat: candidate.skillFileStat, accept } : undefined,
        source: input.source,
        maxBytes: input.limits.maxSkillFileBytes,
        rejectHardlinks: candidate.rejectHardlinks,
      });
      if (!record) {
        return null;
      }
      record.skill.discoveryRoot = { path: path.resolve(input.pluginSkillsDir), worktree: false };
      return { ...record, syncSourceDir: candidate.skillDirRealPath, syncDirName: dirName };
    };
    if (entries.length >= input.limits.maxSkillsLoadedPerSource) {
      remaining.push(deferSkill(published?.target ?? candidate.skillDir, read, sourceOrder));
    } else {
      const record = read();
      if (record) {
        entries.push({
          ...createSkillEntry({ ...record, sourceOrder }),
          publishedTarget: published?.target,
        });
      }
    }
  }
  return { entries, remaining, confirmedLinks };
}

type RankedPluginFile = {
  dir: string;
  filePath: string;
  sourceOrder: number;
  published: boolean;
  discoveryIndex: number;
  linkName?: string;
} & ({ entry: SourceEntry } | Pick<DeferredSkill, "read">);

export function selectPluginEntries(
  files: RankedPluginFile[],
  confirmedLinks?: ReadonlyMap<string, number>,
): SourceEntry[] {
  const unresolved = new Set<string>();
  const knownNames = new Map<string, string>();
  for (const file of files) {
    if (
      file.published ||
      (path.basename(file.filePath) === "SKILL.md" &&
        confirmedLinks?.get(file.dir) === file.sourceOrder)
    ) {
      file.linkName = path.basename(file.dir);
    } else if (!isDirectorySkillInstruction(file.filePath)) {
      file.linkName = path.basename(file.filePath, path.extname(file.filePath));
    }
    if ("entry" in file) {
      unresolved.add(file.entry.skill.name);
      knownNames.set(file.filePath, file.entry.skill.name);
    }
  }
  const strongestFirst = files.toSorted(
    (a, b) =>
      Number(isDirectorySkillInstruction(b.filePath)) -
        Number(isDirectorySkillInstruction(a.filePath)) ||
      b.sourceOrder - a.sourceOrder ||
      comparePluginSkillDirNames(b.linkName ?? "", a.linkName ?? "") ||
      (a.linkName === undefined ? b.discoveryIndex - a.discoveryIndex : 0) ||
      Number("entry" in b) - Number("entry" in a) ||
      Number(b.published) - Number(a.published),
  );
  const entries: SourceEntry[] = [];
  for (const file of strongestFirst) {
    if ("entry" in file) {
      unresolved.delete(file.entry.skill.name);
      entries.push(file.entry);
      continue;
    }
    const known = knownNames.get(file.filePath);
    if (!unresolved.size || (known !== undefined && !unresolved.has(known))) {
      continue;
    }
    const record = file.read((name) => {
      knownNames.set(file.filePath, name);
      return unresolved.has(name);
    });
    if (record) {
      knownNames.set(file.filePath, record.skill.name);
      if (unresolved.delete(record.skill.name)) {
        const entry = (record.entry ??= createSkillEntry(record));
        entries.push({ ...entry, sourceOrder: file.sourceOrder });
      }
    }
  }
  const inlineNames = new Set(
    entries.filter(({ skill }) => !skill.baseDir).map(({ skill }) => skill.name),
  );
  const selected = new Set<string>();
  return entries
    .filter(({ skill }) => {
      if (!inlineNames.has(skill.name)) {
        return true;
      }
      if (selected.has(skill.name)) {
        return false;
      }
      selected.add(skill.name);
      return true;
    })
    .toReversed();
}

export function loadWorkspaceSkillSourceEntries(
  plan: WorkspaceSkillSourcePlan,
  config?: OpenClawConfig,
  batch?: SkillSourceReadBatch,
): WorkspaceSkillSources["entries"] {
  const grouped = new Map<string, WorkspaceSkillSources["entries"]>();
  const roots: readonly ResolvedPluginSkillRoot[] = plan.pluginSkillRoots;
  const pluginOrders = new Map(roots.map((root) => [root.dir, -1]));
  const pluginFiles: RankedPluginFile[] = [];
  const agentRoots = plan.roots.flatMap((root) =>
    root.tier === "workshop"
      ? [root, ...(root.otherOwnerDirs ?? []).map((dir) => ({ dir, pluginId: undefined }))]
      : [],
  );
  const agentIdentities = new Map(
    agentRoots.length > 1 && agentRoots.some((root) => root.pluginId === "skill-workshop")
      ? agentRoots.map((root) => {
          let identity = path.resolve(root.dir);
          try {
            const stat = fs.statSync(root.dir, { bigint: true });
            identity =
              stat.ino !== 0n && stat.ino !== 0xffffffffffffffffn
                ? `${stat.dev}:${stat.ino}`
                : fs.realpathSync.native(root.dir);
          } catch {}
          return [root, identity] as const;
        })
      : [],
  );
  const agentOwners = new Map<string, string | undefined>();
  for (const [root, identity] of agentIdentities) {
    if (!agentOwners.has(identity)) {
      agentOwners.set(identity, root.pluginId);
    } else if (agentOwners.get(identity) !== root.pluginId) {
      agentOwners.set(identity, undefined);
    }
  }
  const addPluginRead = (result: SkillSourceRead, directOrder?: number) => {
    const position = (dir: string, sourceOrder: number, fileName = "SKILL.md") => ({
      dir,
      filePath: path.join(dir, fileName),
      sourceOrder,
      published: directOrder === undefined,
      discoveryIndex: pluginFiles.length,
    });
    for (const { publishedTarget, ...entry } of result.entries) {
      const sourceOrder = directOrder ?? entry.sourceOrder ?? -1;
      entry.sourceOrder = sourceOrder;
      pluginFiles.push({
        ...position(
          publishedTarget ?? (entry.skill.baseDir || path.dirname(entry.skill.filePath)),
          sourceOrder,
          path.basename(entry.skill.filePath),
        ),
        entry,
      });
    }
    for (const candidate of result.remaining ?? []) {
      pluginFiles.push({
        ...position(candidate.dir, directOrder ?? candidate.sourceOrder ?? -1, candidate.fileName),
        read: candidate.read,
      });
    }
  };

  for (const [index, root] of plan.roots.entries()) {
    const { tier, order, otherOwnerDirs: _otherOwnerDirs, ...policy } = root;
    const identity = agentIdentities.get(root);
    const input = {
      ...policy,
      config,
      ...(identity === undefined ? {} : { pluginId: agentOwners.get(identity) }),
    };
    const plugin = tier === "extra" && pluginOrders.has(root.dir);
    const sourceOrder = order ?? index;
    const result = readSource(batch, [plugin ? "plugin" : "root", input], () => {
      const remaining: DeferredSkill[] | undefined = plugin ? [] : undefined;
      const entries = loadSkillRootRecords(input, remaining).map(createSkillEntry);
      return { entries, remaining };
    });
    if (plugin) {
      pluginOrders.set(root.dir, sourceOrder);
      addPluginRead(result, sourceOrder);
    } else {
      const records = grouped.get(tier) ?? [];
      const rank = tier === "extra" ? sourceOrder : order;
      for (const entry of result.entries) {
        records.push(rank === undefined ? entry : { ...entry, sourceOrder: rank });
      }
      grouped.set(tier, records);
    }
  }
  let confirmedLinks: ReadonlyMap<string, number> | undefined;
  if (plan.pluginSkillsDir && pluginOrders.size) {
    const directTargets = new Map(pluginFiles.map((file) => [file.dir, file.sourceOrder]));
    const sameHardlinkPolicy = roots.every(
      (root) => root.rejectHardlinks === roots[0]?.rejectHardlinks,
    );
    const directLinkNames: string[] = [];
    const uncoveredTargets: string[] = [];
    const pluginSkillRoots: (ResolvedPluginSkillRoot & { sourceOrder: number })[] = [];
    for (const root of roots) {
      const sourceOrder = pluginOrders.get(root.dir) ?? -1;
      for (const target of root.linkTargets ?? []) {
        if (directTargets.has(target)) {
          directLinkNames.push(path.basename(target));
        }
        if (directTargets.get(target) !== sourceOrder || !sameHardlinkPolicy) {
          uncoveredTargets.push(path.basename(target));
        }
      }
      pluginSkillRoots.push({ ...root, sourceOrder });
    }
    const input = {
      pluginSkillsDir: plan.pluginSkillsDir,
      pluginSkillRoots,
      uncoveredTargets,
      directLinkNames,
      source: "openclaw-extra",
      limits: resolveSkillDiscoveryLimits(config),
    };
    const generated = readSource(batch, ["generated", input], () =>
      loadPublishedPluginSkills(input),
    );
    confirmedLinks = generated.confirmedLinks;
    addPluginRead(generated);
  }
  if (pluginFiles.length) {
    const plugins = selectPluginEntries(pluginFiles, confirmedLinks);
    const extras = grouped.get("extra");
    grouped.set(
      "extra",
      extras?.length
        ? extras
            .concat(plugins)
            .toSorted(
              (a, b) =>
                Number(Boolean(a.skill.baseDir)) - Number(Boolean(b.skill.baseDir)) ||
                (a.sourceOrder ?? -1) - (b.sourceOrder ?? -1),
            )
        : plugins,
    );
  }
  grouped
    .get("bundled")
    ?.sort(
      (left, right) =>
        left.skill.name.localeCompare(right.skill.name, "en") ||
        left.skill.source.localeCompare(right.skill.source, "en"),
    );
  return ["extra", "bundled", "workshop", "managed", "personal", "workspace"].flatMap(
    (tier) => grouped.get(tier) ?? [],
  );
}

export function loadExecutionSkillEntries(
  executionWorkspaceDir: string,
  config?: OpenClawConfig,
  batch?: SkillSourceReadBatch,
): SkillEntry[] {
  return resolveWorkspaceSkillDirectories(executionWorkspaceDir).flatMap((root) => {
    const input = { ...root, config };
    return readSource(batch, ["root", input], () => ({
      entries: loadSkillRootRecords(input).map(createSkillEntry),
    })).entries;
  });
}
