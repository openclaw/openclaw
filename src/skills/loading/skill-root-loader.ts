import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { shouldRejectHardlinkedPluginFiles } from "../../plugins/hardlink-policy.js";
import type { SkillEntry } from "../types.js";
import {
  loadSingleSkillDirectory,
  type LoadedLocalSkill,
  type LocalSkillLoadDiagnostic,
} from "./local-loader.js";
import { comparePluginSkillDirNames, type ResolvedPluginSkillRoot } from "./plugin-skill-root.js";
import { createSkillEntry } from "./skill-entry-metadata.js";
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
  syncSourceDir?: string;
  syncDirName?: string;
};

type SourceEntry = WorkspaceSkillSources["entries"][number];
type DeferredRecord = LoadedSkillRecord & { entry?: SourceEntry };
type NameFilter = (name: string) => boolean;
type DeferredSkill = {
  dir: string;
  sourceOrder?: number;
  read: (accept: NameFilter) => DeferredRecord | null;
};

type SkillSourceRead = {
  entries: (SourceEntry & { publishedTarget?: string })[];
  remaining?: DeferredSkill[];
  confirmedLinks?: ReadonlyMap<string, number>;
};

/** Cache checked facts, including a failed read, for this source's scan batch. */
function deferSkill(dir: string, load: DeferredSkill["read"], sourceOrder?: number): DeferredSkill {
  let record: DeferredRecord | null | undefined;
  let name: string | undefined;
  return {
    dir,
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

/** Reads shared only within one synchronous discovery pass and environment. */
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
  // Discovery selected one terminal SKILL.md; retain its parsed facts.
  const record: LoadedSkillRecord = { skill: loaded.skill, frontmatter: loaded.frontmatter };
  if (!params.canonicalSkillDir) {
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

/** Loads one skill root under the configured discovery limits and symlink/hardlink policy. */
export function loadSkillRootRecords(
  params: {
    dir: string;
    source: string;
    worktree?: boolean;
    config?: OpenClawConfig;
    rejectHardlinks?: boolean;
    mode?: "audit";
    terminal?: true;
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
    // Prompt budgets must not hide installed skills. Keep larger configured
    // traversal bounds, and use the existing default file cap for audit reads.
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
  const discovered = discoverSkillCandidates({
    dir: params.dir,
    source: params.source,
    limits,
    allowedSymlinkTargetRealPaths,
    terminal: params.terminal,
    acceptDirectChild: params.acceptDirectChild,
    onDiagnostic: params.onDiagnostic,
  });
  const maxSkillsLoadedPerSource = Math.max(0, limits.maxSkillsLoadedPerSource);
  const loadCandidate = (candidate: CandidateSkillDir, accept?: NameFilter) => {
    const record = loadContainedSkillRecord({
      skillDir: candidate.skillDir,
      rootRealPath: candidate.skillDirRealPath,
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
      record.skill.discoveryRoot = discoveryRoot;
    }
    return record;
  };
  if (discovered.configuredRootCandidate) {
    const rootRecord = loadCandidate(discovered.configuredRootCandidate);
    if (rootRecord) {
      return [rootRecord];
    }
  }

  const loadedSkills: LoadedSkillRecord[] = [];
  for (const candidate of discovered.candidates) {
    if (
      params.mode !== "audit" &&
      !discovered.rootIsSkill &&
      loadedSkills.length >= maxSkillsLoadedPerSource
    ) {
      if (!remaining) {
        break;
      }
      remaining.push(deferSkill(candidate.skillDir, (accept) => loadCandidate(candidate, accept)));
      continue;
    }
    const record = loadCandidate(candidate);
    if (record) {
      loadedSkills.push(record);
    }
  }
  return loadedSkills;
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
    // Containment determines file policy. Only the published target identifies its producer.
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
  sourceOrder: number;
  published: boolean;
  discoveryIndex: number;
  linkName?: string;
} & ({ entry: SourceEntry } | Pick<DeferredSkill, "read">);

/** Budgets determine which names are visible. Resolve those names in one stable file order. */
function selectPluginEntries(
  files: RankedPluginFile[],
  confirmedLinks?: ReadonlyMap<string, number>,
): SourceEntry[] {
  const unresolved = new Set<string>();
  const knownNames = new Map<string, string>();
  for (const file of files) {
    if (file.published || confirmedLinks?.get(file.dir) === file.sourceOrder) {
      file.linkName = path.basename(file.dir);
    }
    if ("entry" in file) {
      unresolved.add(file.entry.skill.name);
      knownNames.set(file.dir, file.entry.skill.name);
    }
  }
  // Preserve the two source orders: generated links sort by basename, while grouped
  // files keep their position in the direct scan. Last-wins applies within each order.
  const strongestFirst = files.toSorted(
    (a, b) =>
      b.sourceOrder - a.sourceOrder ||
      comparePluginSkillDirNames(b.linkName ?? "", a.linkName ?? "") ||
      (a.linkName === undefined ? b.discoveryIndex - a.discoveryIndex : 0) ||
      Number("entry" in b) - Number("entry" in a) ||
      Number(b.published) - Number(a.published),
  );
  const entries: SourceEntry[] = [];
  for (const file of strongestFirst) {
    if ("entry" in file) {
      // Other admitted copies still participate in the ordinary collision diagnostics.
      unresolved.delete(file.entry.skill.name);
      entries.push(file.entry);
      continue;
    }
    const known = knownNames.get(file.dir);
    if (!unresolved.size || (known !== undefined && !unresolved.has(known))) {
      continue;
    }
    const record = file.read((name) => {
      knownNames.set(file.dir, name);
      return unresolved.has(name);
    });
    if (record) {
      knownNames.set(file.dir, record.skill.name);
      if (unresolved.delete(record.skill.name)) {
        const entry = (record.entry ??= createSkillEntry(record));
        entries.push({ ...entry, sourceOrder: file.sourceOrder });
      }
    }
  }
  return entries.toReversed();
}

/** Scan selected roots on their owning host, retaining native precedence and file rules. */
export function loadWorkspaceSkillSourceEntries(
  plan: WorkspaceSkillSourcePlan,
  config?: OpenClawConfig,
  batch?: SkillSourceReadBatch,
): WorkspaceSkillSources["entries"] {
  const grouped = new Map<string, WorkspaceSkillSources["entries"]>();
  const roots: readonly ResolvedPluginSkillRoot[] = plan.pluginSkillRoots;
  const pluginOrders = new Map(roots.map((root) => [root.dir, -1]));
  const pluginFiles: RankedPluginFile[] = [];
  const addPluginRead = (result: SkillSourceRead, directOrder?: number) => {
    const position = (dir: string, sourceOrder: number) => ({
      dir,
      sourceOrder,
      published: directOrder === undefined,
      discoveryIndex: pluginFiles.length,
    });
    for (const { publishedTarget, ...entry } of result.entries) {
      const sourceOrder = directOrder ?? entry.sourceOrder ?? -1;
      entry.sourceOrder = sourceOrder;
      pluginFiles.push({
        ...position(publishedTarget ?? entry.skill.baseDir, sourceOrder),
        entry,
      });
    }
    for (const candidate of result.remaining ?? []) {
      pluginFiles.push({
        ...position(candidate.dir, directOrder ?? candidate.sourceOrder ?? -1),
        read: candidate.read,
      });
    }
  };

  for (const [index, root] of plan.roots.entries()) {
    const { tier, order, ...policy } = root;
    const input = { ...policy, config };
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
    const owners = new Map(roots.map((root) => [pluginOrders.get(root.dir), root.pluginId]));
    const plugins = selectPluginEntries(pluginFiles, confirmedLinks);
    for (const entry of plugins) {
      const pluginId =
        entry.sourceOrder === undefined || entry.sourceOrder < 0
          ? undefined
          : owners.get(entry.sourceOrder);
      if (pluginId) {
        entry.skill = { ...entry.skill, pluginId };
      }
    }
    const extras = grouped.get("extra");
    grouped.set(
      "extra",
      extras?.length
        ? extras.concat(plugins).toSorted((a, b) => (a.sourceOrder ?? -1) - (b.sourceOrder ?? -1))
        : plugins,
    );
  }
  // Custodian and bundled records share a tier and deterministic collision order.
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
