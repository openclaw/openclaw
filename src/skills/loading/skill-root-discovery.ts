import fs from "node:fs";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolvePathViaExistingAncestorSync, safeRealpathSync } from "../../infra/boundary-path.js";
import { isMissingPathError } from "../../infra/errors.js";
import { walkDirectorySync } from "../../infra/fs-safe.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS,
  readClawHubSkillsLockfileStatusSync,
} from "../lifecycle/clawhub-store.js";
import type { LocalSkillLoadDiagnostic } from "./local-loader.js";
import type { PluginSkillPublication, PluginSkillRoot } from "./plugin-skill-root.js";
import { compactSkillPath } from "./skill-paths.js";
import { tryRealpath } from "./symlink-targets.js";
import type { ResolvedSkillDiscoveryLimits } from "./workspace-skill-sources.types.js";

export type { ResolvedSkillDiscoveryLimits } from "./workspace-skill-sources.types.js";

const skillsLogger = createSubsystemLogger("skills");
const reportedEscapedSkillPaths = new Map<string, string>();

const DEFAULT_MAX_CANDIDATES_PER_ROOT = 300;
const DEFAULT_MAX_SKILLS_LOADED_PER_SOURCE = 200;
const DEFAULT_MAX_SKILL_FILE_BYTES = 256_000;
const DEFAULT_MIN_RAW_ENTRIES_PER_DIRECTORY_SCAN = 1_000;
const DEFAULT_MAX_RAW_ENTRIES_PER_DIRECTORY_SCAN = 10_000;
const MAX_GROUPED_SKILL_SCAN_DEPTH = 6;
const MAX_CONFIGURED_ROOT_GROUPED_SKILL_SCAN_DEPTH = 2;

type SkillDiscoveryReporter = (diagnostic: LocalSkillLoadDiagnostic) => void;

export type CandidateSkillDir = {
  skillDir: string;
  skillDirRealPath: string;
  skillFileRealPath?: string;
  name: string;
  skillFileStat?: fs.Stats;
  fileName?: string;
  resourceScope?: "file";
  outsideCandidateLimit?: boolean;
};

type PluginSkillCandidate = {
  skillDir: string;
  skillDirRealPath: string;
  rejectHardlinks: boolean;
  skillFileStat: fs.Stats;
  rankOnly: boolean;
};

type SkillDiscoveryBudget = {
  remainingDirectoryScans: number;
  remainingRawEntries: number;
  truncated: boolean;
};

export function resolveSkillDiscoveryLimits(config?: OpenClawConfig): ResolvedSkillDiscoveryLimits {
  const limits = config?.skills?.limits;
  return {
    maxCandidatesPerRoot: limits?.maxCandidatesPerRoot ?? DEFAULT_MAX_CANDIDATES_PER_ROOT,
    maxSkillsLoadedPerSource:
      limits?.maxSkillsLoadedPerSource ?? DEFAULT_MAX_SKILLS_LOADED_PER_SOURCE,
    maxSkillFileBytes: limits?.maxSkillFileBytes ?? DEFAULT_MAX_SKILL_FILE_BYTES,
  };
}

function listChildDirectories(
  dir: string,
  opts: {
    followSymlinks?: boolean;
    captureEntryNames?: boolean;
    maxCandidateDirs?: number;
    budget?: SkillDiscoveryBudget;
    onDiagnostic?: SkillDiscoveryReporter;
  },
) {
  const { budget } = opts;
  const observedNames = opts.captureEntryNames ? new Set<string>() : undefined;
  if (budget && (budget.remainingDirectoryScans <= 0 || budget.remainingRawEntries <= 0)) {
    budget.truncated = true;
    return { dirs: [], scannedEntryCount: 0, truncated: false, observedNames, unavailable: true };
  }
  if (budget) {
    budget.remainingDirectoryScans -= 1;
  }
  const maxRawEntriesToScan =
    opts.maxCandidateDirs === undefined
      ? undefined
      : resolveRawEntryScanLimit(opts.maxCandidateDirs);
  const scan = walkDirectorySync(dir, {
    maxDepth: 1,
    maxEntries: budget
      ? Math.min(maxRawEntriesToScan ?? budget.remainingRawEntries, budget.remainingRawEntries)
      : maxRawEntriesToScan,
    symlinks: opts.followSymlinks === false && !opts.captureEntryNames ? "skip" : "include",
    include: (entry) => {
      observedNames?.add(entry.name);
      return (
        (entry.kind === "directory" ||
          (opts.followSymlinks !== false && entry.kind === "symlink")) &&
        !entry.name.startsWith(".") &&
        entry.name !== "node_modules"
      );
    },
  });
  const dirs = scan.entries.flatMap((entry) => {
    try {
      return entry.kind === "directory" || fs.statSync(entry.path).isDirectory()
        ? [entry.name]
        : [];
    } catch (error) {
      opts.onDiagnostic?.({ kind: "read", path: entry.path, message: String(error) });
      return [];
    }
  });
  for (const failure of scan.failedDirs) {
    if (!isMissingPathError(failure.error)) {
      opts.onDiagnostic?.({ kind: "read", path: failure.path, message: String(failure.error) });
    }
  }
  if (budget) {
    budget.remainingRawEntries = Math.max(0, budget.remainingRawEntries - scan.scannedEntryCount);
    budget.truncated ||= scan.truncated;
  }
  return {
    dirs,
    scannedEntryCount: scan.scannedEntryCount,
    truncated: scan.truncated,
    observedNames,
    unavailable: scan.failedDirs.length > 0,
  };
}

function resolveRawEntryScanLimit(maxCandidateDirs: number): number {
  if (maxCandidateDirs <= 0) {
    return 0;
  }
  return Math.min(
    DEFAULT_MAX_RAW_ENTRIES_PER_DIRECTORY_SCAN,
    Math.max(DEFAULT_MIN_RAW_ENTRIES_PER_DIRECTORY_SCAN, maxCandidateDirs * 10),
  );
}

function createSkillDiscoveryBudget(maxCandidateDirs: number): SkillDiscoveryBudget {
  const normalized = Math.max(0, maxCandidateDirs);
  return {
    remainingDirectoryScans: normalized * MAX_GROUPED_SKILL_SCAN_DEPTH,
    remainingRawEntries: resolveRawEntryScanLimit(normalized) * (normalized + 1),
    truncated: false,
  };
}

function inspectSkillFileCandidate(
  skillDir: string,
  fileName = "SKILL.md",
): { present: boolean; stat?: fs.Stats } {
  try {
    return { present: true, stat: fs.lstatSync(path.join(skillDir, fileName)) };
  } catch (error) {
    return { present: !isMissingPathError(error) };
  }
}

function hasSkillFileCandidate(skillDir: string): boolean {
  return inspectSkillFileCandidate(skillDir).present;
}

function containsDiscoverableSkill(
  dir: string,
  opts: {
    maxCandidateDirs: number;
    skipTopLevelDirName?: string;
    legacyMarker?: (dir: string) => string | undefined;
    includeRoot?: boolean;
    symlinkCandidates?: boolean;
  },
): boolean {
  const discoveryBudget = createSkillDiscoveryBudget(opts.maxCandidateDirs);
  const queue: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
  for (const candidate of queue) {
    if ((opts.includeRoot || candidate.depth > 0) && hasSkillFileCandidate(candidate.dir)) {
      return true;
    }
    if (candidate.depth === 1 && opts.legacyMarker?.(candidate.dir)) {
      return true;
    }
    if (candidate.depth >= MAX_GROUPED_SKILL_SCAN_DEPTH) {
      continue;
    }
    if (
      opts.symlinkCandidates &&
      hasCandidateSymlinkChild(
        candidate.dir,
        candidate.depth === 0 ? opts.skipTopLevelDirName : undefined,
        resolveRawEntryScanLimit(opts.maxCandidateDirs),
      )
    ) {
      return true;
    }
    const childDirs = listChildDirectories(candidate.dir, {
      budget: discoveryBudget,
      followSymlinks: false,
      maxCandidateDirs: opts.maxCandidateDirs,
    }).dirs;
    for (const childDir of childDirs.toSorted().slice(0, opts.maxCandidateDirs)) {
      if (candidate.depth === 0 && childDir === opts.skipTopLevelDirName) {
        continue;
      }
      queue.push({ dir: path.join(candidate.dir, childDir), depth: candidate.depth + 1 });
    }
  }
  return false;
}

function hasCandidateSymlinkChild(
  dir: string,
  skipName: string | undefined,
  maxEntriesToScan: number,
): boolean {
  const maxEntries = Math.max(0, maxEntriesToScan);
  if (maxEntries === 0) {
    return false;
  }
  let handle: fs.Dir | undefined;
  try {
    handle = fs.opendirSync(dir);
    for (let scanned = 0; scanned < maxEntries; scanned += 1) {
      const entry = handle.readSync();
      if (!entry) {
        break;
      }
      if (entry.name === skipName || entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }
      if (entry.isSymbolicLink()) {
        return true;
      }
    }
  } catch {
    return false;
  } finally {
    handle?.closeSync();
  }
  return false;
}

export function isSymlinkPath(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function warnEscapedSkillPath(params: {
  source: string;
  rootDir: string;
  rootRealPath: string;
  candidatePath: string;
  candidateRealPath: string;
}) {
  const key = JSON.stringify([params.source, params.rootDir, params.candidatePath]);
  if (reportedEscapedSkillPaths.get(key) === params.candidateRealPath) {
    return;
  }
  reportedEscapedSkillPaths.set(key, params.candidateRealPath);
  pruneMapToMaxSize(reportedEscapedSkillPaths, 1024);
  const compactRootDir = compactSkillPath(params.rootDir);
  const compactRootRealPath = compactSkillPath(params.rootRealPath);
  const compactCandidatePath = compactSkillPath(params.candidatePath);
  const compactCandidateRealPath = compactSkillPath(params.candidateRealPath);
  const rootResolved =
    path.resolve(params.rootDir) === params.rootRealPath
      ? ""
      : ` rootResolved=${compactRootRealPath}`;
  const candidateIsSymlink = isSymlinkPath(params.candidatePath);
  const bundled = params.source === "openclaw-bundled";
  const reason = bundled
    ? candidateIsSymlink
      ? "bundled-symlink-escape"
      : "bundled-root-escape"
    : candidateIsSymlink
      ? "symlink-escape"
      : "path-escape";
  const consoleHint = `reason=${reason}${bundled ? " hint=likely-stray-local-symlink-or-checkout-mutation" : ""}`;
  skillsLogger.warn("Skipping escaped skill path outside its configured root.", {
    source: params.source,
    rootDir: params.rootDir,
    rootRealPath: params.rootRealPath,
    path: params.candidatePath,
    realPath: params.candidateRealPath,
    reason,
    consoleMessage:
      `Skipping escaped skill path outside its configured root: ` +
      `source=${params.source} root=${compactRootDir}${rootResolved} ` +
      `${consoleHint} requested=${compactCandidatePath} ` +
      `resolved=${compactCandidateRealPath}`,
  });
}

function resolveContainedSkillPath(params: {
  source: string;
  rootDir: string;
  rootRealPath: string;
  candidatePath: string;
  allowedSymlinkTargetRealPaths?: readonly string[];
  onDiagnostic?: SkillDiscoveryReporter;
}): string | null {
  const candidateRealPath = tryRealpath(params.candidatePath);
  if (!candidateRealPath) {
    params.onDiagnostic?.({
      kind: "read",
      path: params.candidatePath,
      message: "Could not resolve skill path.",
    });
    return null;
  }
  if (
    isPathInside(params.rootRealPath, candidateRealPath) ||
    params.allowedSymlinkTargetRealPaths?.some((root) =>
      isPathInside(path.resolve(root), path.resolve(candidateRealPath)),
    )
  ) {
    return candidateRealPath;
  }
  warnEscapedSkillPath({
    source: params.source,
    rootDir: params.rootDir,
    rootRealPath: params.rootRealPath,
    candidatePath: path.resolve(params.candidatePath),
    candidateRealPath,
  });
  params.onDiagnostic?.({
    kind: "invalid",
    path: params.candidatePath,
    message: "Skill path resolves outside its configured root.",
  });
  return null;
}

function resolveNestedSkillsRoot(
  dir: string,
  maxEntriesToScan: number,
  legacyMarker: (dir: string) => string | undefined,
): string {
  const nested = path.join(dir, "skills");
  try {
    if (!fs.statSync(nested).isDirectory()) {
      return dir;
    }
  } catch {
    return dir;
  }

  const scanLimit = Math.max(0, maxEntriesToScan);
  if (
    !hasSkillFileCandidate(dir) &&
    containsDiscoverableSkill(dir, {
      maxCandidateDirs: scanLimit,
      skipTopLevelDirName: "skills",
      legacyMarker,
      symlinkCandidates: true,
    })
  ) {
    return dir;
  }

  return containsDiscoverableSkill(nested, {
    maxCandidateDirs: scanLimit,
    includeRoot: true,
  })
    ? nested
    : dir;
}

function shouldEnforceConfiguredSkillRootContainment(source: string): boolean {
  return source !== "openclaw-managed" && source !== "agents-skills-personal";
}

function shouldUseConfiguredSymlinkTargets(source: string): boolean {
  return (
    source === "openclaw-workspace" ||
    source === "openclaw-extra" ||
    source === "agents-skills-project"
  );
}

export function canonicalSkillDirForSource(
  source: string,
  skillDirRealPath: string,
): string | undefined {
  return shouldEnforceConfiguredSkillRootContainment(source) ? undefined : skillDirRealPath;
}

function discoverDirectorySkillCandidates(params: {
  dir: string;
  source: string;
  limits: ResolvedSkillDiscoveryLimits;
  unlimitedDirectSkills?: boolean;
  allowedSymlinkTargetRealPaths: readonly string[];
  terminal?: true;
  acceptDirectChild?: (rootDir: string, skillDir: string) => boolean;
  onDiagnostic?: SkillDiscoveryReporter;
}): {
  candidates: CandidateSkillDir[];
  rootIsSkill: boolean;
  configuredRootCandidate?: CandidateSkillDir;
} {
  const { acceptDirectChild } = params;
  const rootDir = path.resolve(params.dir);
  let rootRealPath: string;
  try {
    rootRealPath = fs.realpathSync(resolvePathViaExistingAncestorSync(rootDir));
  } catch (error) {
    if (!isMissingPathError(error)) {
      params.onDiagnostic?.({ kind: "read", path: rootDir, message: String(error) });
    }
    return { candidates: [], rootIsSkill: false };
  }
  if (params.terminal) {
    return {
      candidates: [
        { skillDir: rootDir, skillDirRealPath: rootRealPath, name: path.basename(rootDir) },
      ],
      rootIsSkill: true,
    };
  }
  let tracking: ReturnType<typeof readClawHubSkillsLockfileStatusSync> | undefined;
  const legacyMarker = (dir: string) => {
    if (
      (params.source !== "openclaw-managed" && params.source !== "openclaw-workspace") ||
      path.dirname(dir) !== rootDir
    ) {
      return undefined;
    }
    tracking ??= readClawHubSkillsLockfileStatusSync(path.dirname(rootDir));
    const recorded =
      tracking.kind === "found" && tracking.lock.skills[path.basename(dir)]?.skillFile?.path;
    const marker = CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS.find((name) => name === recorded);
    return marker && marker !== "SKILL.md" && inspectSkillFileCandidate(dir, marker).stat?.isFile()
      ? marker
      : undefined;
  };
  const rootIsContainer = params.source === "openclaw-workshop" || Boolean(acceptDirectChild);
  const baseDir = rootIsContainer
    ? rootDir
    : resolveNestedSkillsRoot(rootDir, params.limits.maxCandidatesPerRoot, legacyMarker);
  const resolveCandidateDirectory = (candidatePath: string, boundaryRealPath: string) => {
    if (!shouldEnforceConfiguredSkillRootContainment(params.source)) {
      return tryRealpath(candidatePath);
    }
    return resolveContainedSkillPath({
      source: params.source,
      rootDir,
      rootRealPath: boundaryRealPath,
      candidatePath,
      allowedSymlinkTargetRealPaths: shouldUseConfiguredSymlinkTargets(params.source)
        ? params.allowedSymlinkTargetRealPaths
        : [],
      onDiagnostic: params.onDiagnostic,
    });
  };
  const baseDirRealPath = resolveCandidateDirectory(baseDir, rootRealPath);
  if (!baseDirRealPath) {
    return { candidates: [], rootIsSkill: false };
  }

  const readCandidate = (
    skillDir: string,
    skillDirRealPath: string,
    name?: string,
    skillFileStat?: fs.Stats,
    fileName?: string,
  ): CandidateSkillDir | undefined => {
    const { source, onDiagnostic } = params;
    const candidate = {
      skillDir,
      skillDirRealPath,
      name: name ?? path.basename(skillDir),
      skillFileStat,
      ...(fileName && { fileName }),
    };
    const candidatePath = path.join(skillDir, fileName ?? "SKILL.md");
    if (source === "openclaw-extra" && process.platform !== "win32" && skillFileStat?.isFile()) {
      const skillFileRealPath = safeRealpathSync(candidatePath);
      if (skillFileRealPath === path.join(skillDirRealPath, "SKILL.md")) {
        return { ...candidate, skillFileRealPath };
      }
    }
    const resolved = resolveContainedSkillPath({
      source,
      rootDir: skillDir,
      rootRealPath: skillDirRealPath,
      candidatePath,
      onDiagnostic,
    });
    const filePath =
      resolved || tryRealpath(candidatePath) ? resolved : path.resolve(candidatePath);
    if (!filePath) {
      return undefined;
    }
    return resolved ? { ...candidate, skillFileRealPath: resolved } : candidate;
  };
  const configuredRootCandidate =
    path.resolve(baseDir) !== rootDir && hasSkillFileCandidate(rootDir)
      ? readCandidate(rootDir, rootRealPath)
      : undefined;
  if (!rootIsContainer && hasSkillFileCandidate(baseDir)) {
    const candidate = readCandidate(baseDir, baseDirRealPath);
    return { candidates: candidate ? [candidate] : [], rootIsSkill: true, configuredRootCandidate };
  }

  const maxCandidatesPerRoot = Math.max(0, params.limits.maxCandidatesPerRoot);
  const maxSkillsLoadedPerSource = Math.max(0, params.limits.maxSkillsLoadedPerSource);
  const nestedSkillsRootPath = path.resolve(baseDir, "skills");
  const baseDirIsNestedSkillsRoot = path.resolve(baseDir) === path.resolve(rootDir, "skills");
  const baseDirLooksLikeSkillsRoot = path.basename(baseDir) === "skills";
  const discoveryBudget = createSkillDiscoveryBudget(maxCandidatesPerRoot);
  const reportTruncatedScan = (
    scan: ReturnType<typeof listChildDirectories>,
    nestedDir?: string,
  ) => {
    const candidateLimitReached = scan.dirs.length > maxCandidatesPerRoot;
    discoveryBudget.truncated ||= candidateLimitReached;
    if (!scan.truncated && !candidateLimitReached) {
      return;
    }
    const subject = nestedDir ? "Nested skills directory" : "Skills root";
    const reason = scan.truncated ? "looks suspiciously large" : "has many entries";
    skillsLogger.warn(`${subject} ${reason}, truncating discovery.`, {
      dir: params.dir,
      baseDir,
      ...(nestedDir
        ? { nestedDir, nestedChildDirCount: scan.dirs.length }
        : { childDirCount: scan.dirs.length }),
      ...(scan.truncated
        ? {
            scannedEntryCount: scan.scannedEntryCount,
            maxEntriesToScan: resolveRawEntryScanLimit(maxCandidatesPerRoot),
          }
        : {}),
      maxCandidatesPerRoot: params.limits.maxCandidatesPerRoot,
      maxSkillsLoadedPerSource: params.limits.maxSkillsLoadedPerSource,
      ...(nestedDir ? { maxGroupedSkillScanDepth: MAX_GROUPED_SKILL_SCAN_DEPTH } : {}),
    });
  };
  const childDirScan = listChildDirectories(baseDir, {
    budget: discoveryBudget,
    followSymlinks: !acceptDirectChild,
    maxCandidateDirs: maxCandidatesPerRoot,
    onDiagnostic: params.onDiagnostic,
  });
  let childDirs = childDirScan.dirs.toSorted();
  const limitedChildren =
    maxSkillsLoadedPerSource === 0 ? [] : childDirs.slice(0, maxCandidatesPerRoot);
  if (
    !acceptDirectChild &&
    maxSkillsLoadedPerSource > 0 &&
    childDirs.includes("skills") &&
    !limitedChildren.includes("skills")
  ) {
    limitedChildren.push("skills");
  }

  if (params.unlimitedDirectSkills) {
    if (childDirScan.truncated || discoveryBudget.truncated) {
      childDirs = listChildDirectories(baseDir, {
        followSymlinks: !acceptDirectChild,
        onDiagnostic: params.onDiagnostic,
      }).dirs.toSorted();
    }
    discoveryBudget.truncated = false;
  } else {
    reportTruncatedScan(childDirScan);
  }

  const skillCandidates: CandidateSkillDir[] = [];
  const legacy: CandidateSkillDir[] = [];
  const groupedChildren = new Set(limitedChildren);
  const scanQueue: Array<{
    skillDir: string;
    name: string;
    depth: number;
    directOnly?: boolean;
  }> = (params.unlimitedDirectSkills ? childDirs : limitedChildren).map((name) => ({
    skillDir: path.join(baseDir, name),
    name,
    depth: name === "skills" && !hasSkillFileCandidate(path.join(baseDir, name)) ? 0 : 1,
    directOnly: !groupedChildren.has(name),
  }));

  for (const candidate of scanQueue) {
    if (acceptDirectChild && !acceptDirectChild(baseDir, candidate.skillDir)) {
      continue;
    }
    const skillDirRealPath = resolveCandidateDirectory(candidate.skillDir, baseDirRealPath);
    if (!skillDirRealPath) {
      continue;
    }

    const file = acceptDirectChild ? undefined : inspectSkillFileCandidate(candidate.skillDir);
    if (acceptDirectChild || file?.present) {
      const found = readCandidate(candidate.skillDir, skillDirRealPath, candidate.name, file?.stat);
      if (found) {
        found.outsideCandidateLimit = candidate.directOnly;
        skillCandidates.push(found);
      }
      continue;
    }

    if (candidate.directOnly) {
      discoveryBudget.truncated = true;
      continue;
    }

    const marker = legacyMarker(candidate.skillDir);
    if (marker) {
      const found = readCandidate(
        candidate.skillDir,
        skillDirRealPath,
        candidate.name,
        undefined,
        marker,
      );
      if (found) {
        legacy.push(found);
      }
    }
    const candidatePath = path.resolve(candidate.skillDir);
    const maxGroupedDepth =
      params.source === "openclaw-extra" &&
      !baseDirIsNestedSkillsRoot &&
      !baseDirLooksLikeSkillsRoot &&
      candidatePath !== nestedSkillsRootPath &&
      !isPathInside(nestedSkillsRootPath, candidatePath)
        ? MAX_CONFIGURED_ROOT_GROUPED_SKILL_SCAN_DEPTH
        : MAX_GROUPED_SKILL_SCAN_DEPTH;
    if (candidate.depth >= maxGroupedDepth) {
      continue;
    }

    const nestedChildScan = listChildDirectories(candidate.skillDir, {
      budget: discoveryBudget,
      maxCandidateDirs: maxCandidatesPerRoot,
      onDiagnostic: params.onDiagnostic,
    });
    const nestedChildren = nestedChildScan.dirs;
    reportTruncatedScan(nestedChildScan, candidate.skillDir);

    for (const nestedName of nestedChildren.toSorted().slice(0, maxCandidatesPerRoot)) {
      scanQueue.push({
        skillDir: path.join(candidate.skillDir, nestedName),
        name: `${candidate.name}/${nestedName}`,
        depth: candidate.depth + 1,
      });
    }
  }

  if (discoveryBudget.truncated) {
    params.onDiagnostic?.({
      kind: "invalid",
      path: rootDir,
      message:
        "Skill inventory reached its discovery limit; inspect the remaining skills separately.",
    });
    skillsLogger.warn("Skills root hit recursive discovery budget, truncating discovery.", {
      dir: params.dir,
      baseDir,
      maxCandidatesPerRoot: params.limits.maxCandidatesPerRoot,
      maxSkillsLoadedPerSource: params.limits.maxSkillsLoadedPerSource,
      maxGroupedSkillScanDepth: MAX_GROUPED_SKILL_SCAN_DEPTH,
    });
  }

  const candidates = skillCandidates.toSorted((a, b) => a.name.localeCompare(b.name));
  candidates.push(...legacy);
  return {
    candidates,
    rootIsSkill: false,
    configuredRootCandidate,
  };
}

export function discoverSkillCandidates(
  params: Parameters<typeof discoverDirectorySkillCandidates>[0] & { markdown?: true },
): ReturnType<typeof discoverDirectorySkillCandidates> {
  if (!params.markdown || params.terminal) {
    return discoverDirectorySkillCandidates(params);
  }
  const rootDir = path.resolve(params.dir);
  const rootRealPath = tryRealpath(rootDir);
  if (!rootRealPath) {
    return discoverDirectorySkillCandidates(params);
  }
  if (path.extname(rootDir).toLowerCase() === ".md" && fs.statSync(rootRealPath).isFile()) {
    if (fs.lstatSync(rootDir).isSymbolicLink()) {
      return { candidates: [], rootIsSkill: true };
    }
    return {
      candidates: [
        {
          skillDir: path.dirname(rootDir),
          skillDirRealPath: path.dirname(rootRealPath),
          name: path.basename(rootDir, path.extname(rootDir)),
          fileName: path.basename(rootDir),
          resourceScope: "file",
        },
      ],
      rootIsSkill: true,
    };
  }
  const discovered = discoverDirectorySkillCandidates(params);
  const maxCandidates = Math.max(0, params.limits.maxCandidatesPerRoot);
  if (!maxCandidates || params.limits.maxSkillsLoadedPerSource <= 0) {
    return discovered;
  }
  const markdown = walkDirectorySync(rootDir, {
    maxDepth: 1,
    maxEntries: resolveRawEntryScanLimit(maxCandidates),
    symlinks: "skip",
    include: ({ kind, name }) =>
      kind === "file" &&
      !name.startsWith(".") &&
      name !== "SKILL.md" &&
      name.toLowerCase().endsWith(".md"),
  });
  for (const entry of markdown.entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    discovered.candidates.push({
      skillDir: rootDir,
      skillDirRealPath: rootRealPath,
      name: path.basename(entry.name, path.extname(entry.name)),
      fileName: entry.name,
      resourceScope: "file",
    });
  }
  if (markdown.truncated) {
    params.onDiagnostic?.({
      kind: "invalid",
      path: rootDir,
      message: "Agent instruction discovery reached its limit.",
    });
    skillsLogger.warn("Agent instruction discovery reached its limit.", {
      dir: params.dir,
      maxCandidatesPerRoot: maxCandidates,
    });
  }
  return discovered;
}

export function* discoverPluginSkills(
  params: {
    pluginSkillsDir: string;
    pluginSkillRoots: readonly PluginSkillRoot[];
    directLinkNames: readonly string[];
    source: string;
    limits: ResolvedSkillDiscoveryLimits;
    publication?: PluginSkillPublication;
  },
  coveredTarget: (name: string, rankOnly: boolean) => string | undefined,
): Generator<PluginSkillCandidate | { coveredTarget: string }> {
  const allowedRoots = params.pluginSkillRoots.map(({ dir, rejectHardlinks }) => ({
    realPath: tryRealpath(dir),
    rejectHardlinks,
  }));
  if (!allowedRoots.some(({ realPath }) => realPath !== null)) {
    return;
  }

  const rootDir = path.resolve(params.pluginSkillsDir);
  if (!params.publication && !fs.existsSync(rootDir)) {
    return;
  }
  const rootRealPath = tryRealpath(rootDir) ?? rootDir;
  const maxCandidatesPerRoot = Math.max(0, params.limits.maxCandidatesPerRoot);
  const maxSkillsLoadedPerSource = Math.max(0, params.limits.maxSkillsLoadedPerSource);
  if (!maxCandidatesPerRoot || !maxSkillsLoadedPerSource) {
    return;
  }
  const childDirScan = listChildDirectories(rootDir, {
    maxCandidateDirs: maxCandidatesPerRoot,
    ...(params.publication ? { followSymlinks: false, captureEntryNames: true } : {}),
  });
  const projectedEntries = params.publication
    ? childDirScan.truncated && !childDirScan.unavailable
      ? [...(childDirScan.observedNames ?? [])].flatMap((name) => {
          const entry = params.publication?.get(name);
          return entry ? [[name, entry] as const] : [];
        })
      : [...params.publication].slice(0, resolveRawEntryScanLimit(maxCandidatesPerRoot))
    : undefined;
  if (projectedEntries) {
    childDirScan.dirs = [
      ...new Set([
        ...(process.platform === "win32" ? [] : childDirScan.dirs),
        ...projectedEntries.flatMap(([name, entry]) =>
          entry.directory && !name.startsWith(".") && name !== "node_modules" ? [name] : [],
        ),
      ]),
    ];
    childDirScan.truncated ||= params.publication!.size > projectedEntries.length;
  }
  const childDirs = childDirScan.dirs.toSorted().slice(0, maxCandidatesPerRoot);
  const windowLength = childDirs.length;
  if (childDirScan.truncated || childDirScan.dirs.length > windowLength) {
    const inWindow = new Set(childDirs);
    for (const name of params.directLinkNames) {
      if (!inWindow.has(name) && !name.startsWith(".") && name !== "node_modules") {
        childDirs.push(name);
      }
    }
  }

  for (const [index, name] of childDirs.entries()) {
    const skillDir = path.join(rootRealPath, name);
    const rankOnly = index >= windowLength;
    const projectedTarget = params.publication?.get(name)?.target;
    const covered = coveredTarget(name, rankOnly);
    if (covered !== undefined) {
      try {
        if ((params.publication ? projectedTarget : fs.readlinkSync(skillDir)) === covered) {
          yield { coveredTarget: covered };
          continue;
        }
      } catch {}
    }
    if (params.publication ? projectedTarget === undefined : !isSymlinkPath(skillDir)) {
      continue;
    }
    const skillDirRealPath = tryRealpath(projectedTarget ?? skillDir);
    const pluginRoot =
      skillDirRealPath &&
      allowedRoots.find(
        ({ realPath }) => realPath !== null && isPathInside(realPath, skillDirRealPath),
      );
    if (!skillDirRealPath || !pluginRoot) {
      if (skillDirRealPath) {
        warnEscapedSkillPath({
          source: params.source,
          rootDir,
          rootRealPath,
          candidatePath: path.resolve(skillDir),
          candidateRealPath: skillDirRealPath,
        });
      }
      continue;
    }

    const skillMd = path.join(params.publication ? skillDirRealPath : skillDir, "SKILL.md");
    let skillMdStat: fs.Stats;
    try {
      skillMdStat = fs.lstatSync(skillMd);
    } catch {
      continue;
    }
    if (!skillMdStat.isFile() || skillMdStat.isSymbolicLink()) {
      continue;
    }
    const skillMdRealPath = tryRealpath(skillMd);
    if (!skillMdRealPath || !isPathInside(skillDirRealPath, skillMdRealPath)) {
      continue;
    }
    yield {
      skillDir,
      skillDirRealPath,
      rejectHardlinks: pluginRoot.rejectHardlinks,
      skillFileStat: skillMdStat,
      rankOnly,
    };
  }
}
