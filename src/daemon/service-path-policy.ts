import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { matchesVersionManagerPath } from "../shared/version-manager-path.js";
import { isBunRuntime, isNodeRuntime } from "./runtime-binary.js";

/** Normalize launcher paths for platform-aware identity comparison. */
export function normalizeServicePathForCompare(
  value: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return platform === "win32" ? path.win32.resolve(trimmed).toLowerCase() : path.resolve(trimmed);
}

export function normalizeServicePathEntry(
  entry: string,
  platform: NodeJS.Platform,
  mode?: "directory-identity",
): string {
  if (mode === "directory-identity" && platform === "linux" && path.posix.isAbsolute(entry)) {
    if (platform !== process.platform) {
      return linuxDirectorySpelling(entry);
    }
    try {
      return fs.realpathSync.native(entry);
    } catch {
      return linuxDirectorySpelling(entry);
    }
  }
  const pathModule = platform === "win32" ? path.win32 : path.posix;
  const normalized = pathModule.normalize(entry).replaceAll("\\", "/");
  if (platform === "win32") {
    return normalizeLowercaseStringOrEmpty(normalized);
  }
  return normalized;
}

export function isNonMinimalServicePathEntry(entry: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return false;
  }
  const normalized = normalizeServicePathEntry(entry, platform);
  // User shell package-manager paths are fragile in non-interactive services and
  // should be replaced by stable system/runtime paths.
  return (
    matchesVersionManagerPath(normalized, "service-path") ||
    normalized.includes("/pnpm/") ||
    normalized.endsWith("/pnpm")
  );
}

export const LINUX_SYSTEM_SERVICE_PATH = ["/usr/local/bin", "/usr/bin", "/bin"] as const;

function linuxDirectorySpelling(dir: string) {
  return (
    "/" +
    dir
      .split("/")
      .filter((part) => part && part !== ".")
      .join("/")
  );
}

export function resolveLinuxServiceRuntimeDir(executable?: string) {
  if (
    !executable ||
    !path.posix.isAbsolute(executable) ||
    !(isNodeRuntime(executable) || isBunRuntime(executable))
  ) {
    return undefined;
  }
  const runtimeDir = linuxDirectorySpelling(path.posix.dirname(executable));
  if (runtimeDir.includes(path.posix.delimiter)) {
    return undefined;
  }
  const identity = normalizeServicePathEntry(runtimeDir, "linux", "directory-identity");
  const matches = (entry: string) => {
    if (!path.posix.isAbsolute(entry)) {
      return false;
    }
    const entrySpelling = linuxDirectorySpelling(entry);
    if (entrySpelling === "/bin" || entrySpelling === "/usr/bin") {
      return entrySpelling === runtimeDir;
    }
    return (
      entry === runtimeDir ||
      normalizeServicePathEntry(entry, "linux", "directory-identity") === identity
    );
  };
  return { dir: runtimeDir, identity, matches };
}

export function createServicePathPolicy(platform: NodeJS.Platform, tmpDir?: string, home?: string) {
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  const native = platform === process.platform;
  const rootSpellings = (root?: string) => {
    if (!root || !platformPath.isAbsolute(root)) {
      return [];
    }
    const normalized = platformPath.join(root, ".");
    if (native) {
      try {
        return [normalized, fs.realpathSync.native(normalized)];
      } catch {
        return [normalized];
      }
    }
    return [normalized];
  };
  const temporaryRoots = [
    platformPath.sep + "proc",
    ...rootSpellings(tmpDir?.trim()),
    ...(native ? rootSpellings(os.tmpdir()) : []),
  ];
  const workingRoots = native ? rootSpellings(process.cwd()) : [];
  const excludedRoots = [...temporaryRoots, ...workingRoots];
  const excludes = (dir: string, roots = excludedRoots) => {
    const within = (candidate: string) =>
      roots.some((root) => candidate === root || candidate.startsWith(root + platformPath.sep));
    return within(dir) || (native && within(resolveIdentityPathViaExistingAncestorSync(dir)));
  };
  function prioritizeRuntime(
    entries: string[],
    executable?: string,
    requiredFirst?: string,
  ): string[] {
    const runtime = resolveLinuxServiceRuntimeDir(executable);
    if (!runtime) {
      return entries;
    }
    const others = entries.filter((entry) => !runtime.matches(entry));
    const installingFromHome =
      native && rootSpellings(home ?? os.homedir()).some((dir) => workingRoots.includes(dir));
    const standard = LINUX_SYSTEM_SERVICE_PATH.some((dir) => dir === runtime.dir);
    const roots = installingFromHome || standard ? temporaryRoots : excludedRoots;
    if (
      excludes(runtime.dir, roots) ||
      (runtime.identity !== runtime.dir && excludes(runtime.identity, roots))
    ) {
      return others;
    }
    if (native) {
      try {
        const stat = fs.statSync(runtime.dir, { throwIfNoEntry: false });
        if (stat && (!stat.isDirectory() || (stat.mode & 0o022) !== 0)) {
          return others;
        }
      } catch {
        return others;
      }
    }
    if (requiredFirst !== undefined && !runtime.matches(requiredFirst)) {
      return entries;
    }
    return [requiredFirst ?? runtime.dir, ...others];
  }
  return { excludes, prioritizeRuntime };
}

export function mergeServicePath(
  nextPath: string | undefined,
  existingPath: string | undefined,
  tmpDir: string | undefined,
  platform: NodeJS.Platform,
  executable?: string,
  home?: string,
): string | undefined {
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  const segments: string[] = [];
  const seen = new Set<string>();
  const policy = createServicePathPolicy(platform, tmpDir, home);
  const normalizePreservedPathSegment = (segment: string): string | undefined => {
    if (!platformPath.isAbsolute(segment)) {
      return undefined;
    }
    const normalized = platformPath.normalize(segment);
    return isNonMinimalServicePathEntry(normalized, platform) || policy.excludes(normalized)
      ? undefined
      : normalized;
  };
  const addPath = (value: string | undefined, options?: { preserve?: boolean }) => {
    if (typeof value !== "string" || value.trim().length === 0) {
      return;
    }
    for (const segment of value.split(platformPath.delimiter)) {
      const trimmed = segment.trim();
      const candidate = options?.preserve ? normalizePreservedPathSegment(trimmed) : trimmed;
      if (!candidate || seen.has(candidate)) {
        continue;
      }
      seen.add(candidate);
      segments.push(candidate);
    }
  };
  addPath(nextPath);
  const normalizeOrderEntry = (entry: string) => {
    const normalized =
      platform === "win32"
        ? normalizeServicePathEntry(entry, platform)
        : platformPath.normalize(entry);
    return normalized.endsWith("/") && normalized !== platformPath.parse(normalized).root
      ? normalized.slice(0, -1)
      : normalized;
  };
  if (platform === "darwin") {
    // LaunchAgents keep only regenerated entries, but the installed order among them
    // survives so the preservation audit accepts the refresh.
    const rank = new Map<string, number>();
    for (const segment of existingPath?.split(platformPath.delimiter) ?? []) {
      const key = normalizeOrderEntry(segment.trim());
      if (!rank.has(key)) {
        rank.set(key, rank.size);
      }
    }
    const position = (segment: string) => rank.get(normalizeOrderEntry(segment));
    const shared = segments
      .filter((segment) => position(segment) !== undefined)
      .toSorted((a, b) => (position(a) ?? 0) - (position(b) ?? 0));
    let next = 0;
    const ordered = segments.map((segment) =>
      position(segment) === undefined ? segment : (shared[next++] ?? segment),
    );
    return ordered.length > 0 ? ordered.join(platformPath.delimiter) : undefined;
  }
  addPath(existingPath, { preserve: true });
  // Regenerated entries are already admitted even when existing-only filters reject them.
  const admitted = new Map(segments.map((segment) => [normalizeOrderEntry(segment), segment]));
  const preserved = (existingPath?.split(platformPath.delimiter) ?? []).flatMap((segment) => {
    const trimmed = segment.trim();
    const normalized = platformPath.normalize(trimmed);
    // Keep admitted spellings because the audit distinguishes trailing separators.
    const entry = seen.has(trimmed)
      ? trimmed
      : seen.has(normalized)
        ? normalized
        : admitted.get(normalizeOrderEntry(trimmed));
    return entry === undefined ? [] : [entry];
  });
  const existing = new Set(preserved.map(normalizeOrderEntry));
  const ordered = [
    ...segments.filter((segment) => !existing.has(normalizeOrderEntry(segment))),
    ...preserved,
  ];
  const result = platform === "linux" ? policy.prioritizeRuntime(ordered, executable) : ordered;
  return result.length > 0 ? result.join(platformPath.delimiter) : undefined;
}
