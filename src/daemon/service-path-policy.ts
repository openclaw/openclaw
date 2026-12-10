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
      return path.posix.join(entry, ".");
    }
    try {
      return fs.realpathSync.native(entry);
    } catch {
      return path.posix.resolve(entry);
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

export function resolveLinuxServiceRuntimeDir(executable?: string) {
  if (
    !executable ||
    !path.posix.isAbsolute(executable) ||
    !(isNodeRuntime(executable) || isBunRuntime(executable))
  ) {
    return undefined;
  }
  const runtimeDir = path.posix.dirname(executable);
  const identity = normalizeServicePathEntry(runtimeDir, "linux", "directory-identity");
  const matches = (entry: string) => {
    if (!path.posix.isAbsolute(entry)) {
      return false;
    }
    if (path.posix.join(entry, ".") === "/bin") {
      return path.posix.join(runtimeDir, ".") === "/bin";
    }
    return (
      entry === runtimeDir ||
      normalizeServicePathEntry(entry, "linux", "directory-identity") === identity
    );
  };
  return { dir: runtimeDir, matches };
}

export function prioritizeLinuxRuntimeDir(
  entries: string[],
  executable?: string,
  requiredFirst?: string,
): string[] {
  const runtime = resolveLinuxServiceRuntimeDir(executable);
  if (!runtime || (requiredFirst !== undefined && !runtime.matches(requiredFirst))) {
    return entries;
  }
  return [requiredFirst ?? runtime.dir, ...entries.filter((entry) => !runtime.matches(entry))];
}

export function mergeServicePath(
  nextPath: string | undefined,
  existingPath: string | undefined,
  tmpDir: string | undefined,
  platform: NodeJS.Platform,
  executable?: string,
): string | undefined {
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  const segments: string[] = [];
  const seen = new Set<string>();
  const native = platform === process.platform;
  const excludedRoots = [tmpDir?.trim(), ...(native ? [os.tmpdir(), process.cwd()] : [])]
    .filter((value): value is string => Boolean(value))
    .flatMap((root) => {
      if (!native) {
        return platformPath.isAbsolute(root) ? [platformPath.join(root, ".")] : [];
      }
      const normalized = platformPath.resolve(root);
      try {
        return [normalized, fs.realpathSync.native(normalized)];
      } catch {
        return [normalized];
      }
    });
  const isSameOrChildPath = (candidate: string, parent: string) =>
    candidate === parent || candidate.startsWith(`${parent}${platformPath.sep}`);
  const normalizePreservedPathSegment = (segment: string): string | undefined => {
    if (!platformPath.isAbsolute(segment)) {
      return undefined;
    }
    const normalized = platformPath.normalize(segment);
    if (isSameOrChildPath(normalized, `${platformPath.sep}proc`)) {
      return undefined;
    }
    if (
      isNonMinimalServicePathEntry(normalized, platform) ||
      excludedRoots.some((root) => isSameOrChildPath(normalized, root))
    ) {
      return undefined;
    }
    if (native) {
      const real = resolveIdentityPathViaExistingAncestorSync(normalized);
      if (excludedRoots.some((root) => isSameOrChildPath(real, root))) {
        return undefined;
      }
    }
    return normalized;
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
  const result = platform === "linux" ? prioritizeLinuxRuntimeDir(ordered, executable) : ordered;
  return result.length > 0 ? result.join(platformPath.delimiter) : undefined;
}
