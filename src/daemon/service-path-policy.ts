import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeStatSync } from "@openclaw/fs-safe/path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isExecutableFile } from "../infra/executable-path.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { matchesVersionManagerPath } from "../shared/version-manager-path.js";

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

export function normalizeServicePathEntry(entry: string, platform: NodeJS.Platform): string {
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
  return (
    matchesVersionManagerPath(normalized, "service-path") ||
    normalized.includes("/pnpm/") ||
    normalized.endsWith("/pnpm")
  );
}

export function runtimeCliPaths(runtime: string, executable?: string): string[] {
  const resolved = resolveIdentityPathViaExistingAncestorSync(runtime);
  const paths = new Set([executable ?? resolved]);
  if (!executable || resolved === executable) {
    paths.add(runtime);
  }
  return [...paths].map((file) => path.join(path.dirname(file), "openclaw"));
}

function cliFileId(file: string): string | undefined {
  const stat = safeStatSync(file);
  return stat ? `${stat.dev}:${stat.ino}` : undefined;
}

// Keep the old runtime directory in place for other tools. Only its conflicting
// CLI file loses priority, including when PATH names it through a link.
export function appCliSearchDirs(dirs: string[], retired?: string) {
  const excluded: string[] = [];
  if (!retired) {
    return { search: dirs, excluded };
  }
  const ids = new Set(retired.split(","));
  const search: string[] = [];
  for (const dir of dirs) {
    const file = `${dir}/openclaw`;
    if (ids.has(cliFileId(file) ?? "")) {
      excluded.push(file);
    } else {
      search.push(dir);
    }
  }
  return { search, excluded };
}

export function retiredRuntimeClis(
  dirs: string[],
  bin: string,
  runtime: string,
  previous: string | undefined,
  retired: string | undefined,
): string | undefined {
  if (!previous || previous === runtime || !path.isAbsolute(previous)) {
    return retired;
  }
  const ids = new Set(retired?.split(","));
  for (const file of runtimeCliPaths(previous)) {
    const id = cliFileId(file);
    if (id && isExecutableFile(file)) {
      ids.add(id);
    }
  }
  if (!ids.size) {
    return undefined;
  }
  const saved = new Set(dirs.map((dir) => cliFileId(`${dir}/openclaw`)));
  saved.delete(cliFileId(path.join(bin, "openclaw")));
  return [...ids].filter((id) => saved.has(id)).join(",") || undefined;
}

export function hasNonRuntimeCli(dirs: string[], runtime: string, retired?: string): boolean {
  const siblings = new Set(runtimeCliPaths(runtime).map(cliFileId));
  return appCliSearchDirs(dirs, retired).search.some((dir) => {
    const file = `${dir}/openclaw`;
    return isExecutableFile(file) && !siblings.has(cliFileId(file));
  });
}

export function mergeServicePath(
  nextPath: string | undefined,
  existingPath: string | undefined,
  tmpDir: string | undefined,
  platform: NodeJS.Platform,
  appCli?: { bin: string; runtime: string; retired?: string },
): string | undefined {
  const segments: string[] = [];
  const seen = new Set<string>();
  const normalizedTmpDirs = [tmpDir, os.tmpdir()]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value))
    .map((value) => path.resolve(value));
  const realTmpDirs = normalizedTmpDirs.map((tmpRoot) => {
    try {
      return path.normalize(fs.realpathSync.native(tmpRoot));
    } catch {
      return tmpRoot;
    }
  });
  const isSameOrChildPath = (candidate: string, parent: string) =>
    candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
  const isUnsafeProcPath = (candidate: string) =>
    candidate === `${path.sep}proc` || candidate.startsWith(`${path.sep}proc${path.sep}`);
  const normalizePreservedPathSegment = (segment: string): string | undefined => {
    if (!path.isAbsolute(segment)) {
      return undefined;
    }
    const normalized = path.normalize(segment);
    if (isUnsafeProcPath(normalized)) {
      return undefined;
    }
    const cwd = path.resolve(process.cwd());
    if (isSameOrChildPath(normalized, cwd)) {
      return undefined;
    }
    const realSegment = resolveIdentityPathViaExistingAncestorSync(normalized);
    try {
      const realCwd = path.normalize(fs.realpathSync.native(cwd));
      if (isSameOrChildPath(realSegment, realCwd)) {
        return undefined;
      }
    } catch {}
    if (isNonMinimalServicePathEntry(normalized, platform)) {
      return undefined;
    }
    return [...normalizedTmpDirs, ...realTmpDirs].some(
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
    for (const segment of value.split(path.delimiter)) {
      const dir = appCli ? segment : segment.trim();
      const candidate = options?.preserve ? normalizePreservedPathSegment(dir) : dir;
      if (!candidate || seen.has(candidate)) {
        continue;
      }
      seen.add(candidate);
      segments.push(candidate);
    }
  };
  addPath(nextPath);
  const platformPath = platform === "win32" ? path.win32 : path.posix;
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
    const rank = new Map<string, number>();
    for (const segment of existingPath?.split(path.delimiter) ?? []) {
      const key = normalizeOrderEntry(appCli ? segment : segment.trim());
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
    if (appCli && !seen.has(appCli.bin)) {
      const { bin, runtime } = appCli;
      const saved = position(bin);
      if (saved !== undefined) {
        const before = ordered.findIndex((dir) => (position(dir) ?? -1) > saved);
        ordered.splice(before < 0 ? ordered.length : before, 0, bin);
      } else if (!hasNonRuntimeCli(shared, runtime, appCli.retired)) {
        ordered.push(bin);
      }
    }
    return ordered.length > 0 ? ordered.join(path.delimiter) : undefined;
  }
  addPath(existingPath, { preserve: true });
  const admitted = new Map(segments.map((segment) => [normalizeOrderEntry(segment), segment]));
  const preserved = (existingPath?.split(path.delimiter) ?? []).flatMap((segment) => {
    const trimmed = segment.trim();
    const normalized = platformPath.normalize(trimmed);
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
  return ordered.length > 0 ? ordered.join(path.delimiter) : undefined;
}
