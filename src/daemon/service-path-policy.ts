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

export function prioritizeLinuxRuntimeDir(
  entries: string[],
  executable?: string,
  requiredFirst?: string,
): string[] {
  if (
    !executable ||
    !path.posix.isAbsolute(executable) ||
    !(isNodeRuntime(executable) || isBunRuntime(executable))
  ) {
    return entries;
  }
  const runtimeDir = path.posix.dirname(executable);
  const identity = normalizeServicePathEntry(runtimeDir, "linux", "directory-identity");
  const matches = (entry: string) =>
    path.posix.isAbsolute(entry) &&
    (entry === runtimeDir ||
      normalizeServicePathEntry(entry, "linux", "directory-identity") === identity);
  if (requiredFirst !== undefined && !matches(requiredFirst)) {
    return entries;
  }
  return [requiredFirst ?? runtimeDir, ...entries.filter((entry) => !matches(entry))];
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
  const normalizeHostPath = (value: string) =>
    platformPath.normalize(value.split(path.sep).join(platformPath.sep));
  const tmpDirs = [tmpDir, os.tmpdir()]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value))
    .flatMap((root) => {
      const normalized = platformPath.resolve(root);
      try {
        return [normalized, normalizeHostPath(fs.realpathSync.native(root))];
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
    const cwd = platformPath.resolve();
    if (isSameOrChildPath(normalized, cwd)) {
      return undefined;
    }
    const realSegment = normalizeHostPath(resolveIdentityPathViaExistingAncestorSync(normalized));
    try {
      const realCwd = normalizeHostPath(fs.realpathSync.native(process.cwd()));
      if (isSameOrChildPath(realSegment, realCwd)) {
        return undefined;
      }
    } catch {
      // Unavailable cwd identity leaves the lexical check in force.
    }
    if (isNonMinimalServicePathEntry(normalized, platform)) {
      return undefined;
    }
    return tmpDirs.some(
      (tmpRoot) =>
        isSameOrChildPath(normalized, tmpRoot) || isSameOrChildPath(realSegment, tmpRoot),
    )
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
  const result = platform === "linux" ? prioritizeLinuxRuntimeDir(ordered, executable) : ordered;
  return result.length > 0 ? result.join(platformPath.delimiter) : undefined;
}
