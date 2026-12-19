import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { probePathSuffixAliasesSync, resolvePathPrefixSync } from "@openclaw/fs-safe/advanced";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { resolveStateDir } from "../config/paths.js";
import { hasErrnoCode } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";

type OpenClawAgentSqlitePathOptions = {
  agentId: string;
  env?: NodeJS.ProcessEnv;
  path?: string;
};

export const INCOGNITO_AGENT_SQLITE_BASENAME = "incognito-openclaw-agent.sqlite";

const agentSqlitePaths = new Map<string, string>();
const agentSqlitePathKeys = agentSqlitePaths.keys();

export function resolveOpenClawAgentSqlitePath(options: OpenClawAgentSqlitePathOptions): string {
  if (options.path != null) {
    return path.resolve(options.path);
  }
  const agentId = normalizeAgentId(options.agentId);
  const stateDir = resolveStateDir(options.env ?? process.env);
  const cacheKey = `${agentId}:${stateDir}`;
  const cached = agentSqlitePaths.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const resolved = path.resolve(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite");
  agentSqlitePaths.set(cacheKey, resolved);
  if (agentSqlitePaths.size > 256) {
    const oldest = agentSqlitePathKeys.next();
    if (!oldest.done) {
      agentSqlitePaths.delete(oldest.value);
    }
  }
  return resolved;
}

export function resolveIncognitoOpenClawAgentSqlitePath(
  options: Omit<OpenClawAgentSqlitePathOptions, "path">,
): string {
  return path.join(
    path.dirname(resolveOpenClawAgentSqlitePath(options)),
    INCOGNITO_AGENT_SQLITE_BASENAME,
  );
}

export function isIncognitoOpenClawAgentSqlitePath(
  pathname: string,
  options: Omit<OpenClawAgentSqlitePathOptions, "path">,
): boolean {
  const resolved = path.resolve(pathname);
  return (
    path.basename(resolved) === INCOGNITO_AGENT_SQLITE_BASENAME &&
    resolved === resolveIncognitoOpenClawAgentSqlitePath(options)
  );
}

export function resolveExplicitIncognitoAgentSqliteTarget(
  pathname: string | undefined,
  options: { agentId?: string; env?: NodeJS.ProcessEnv } = {},
): { agentId: string; env: NodeJS.ProcessEnv; path: string } | undefined {
  if (!pathname || path.basename(pathname) !== INCOGNITO_AGENT_SQLITE_BASENAME) {
    return undefined;
  }
  const resolved = path.resolve(pathname);
  const agentId = normalizeAgentId(
    options.agentId ?? path.basename(path.dirname(path.dirname(resolved))),
  );
  const env = options.env ?? { OPENCLAW_STATE_DIR: path.resolve(resolved, "../../../..") };
  if (!isIncognitoOpenClawAgentSqlitePath(resolved, { agentId, env })) {
    throw new Error("Explicit incognito database target does not match its agent and state root");
  }
  return { agentId, env, path: resolved };
}

export type AgentDatabasePathIdentity = { lexicalPath: string } & (
  | { realPath: string; device: string; inode: string }
  | {
      parentDevice: string;
      parentInode: string;
      parentRealPath: string;
      unresolvedSuffix: string;
    }
);

const missingSuffixAliasCache = new Map<string, boolean>();

const hasNonAscii = (value: string) =>
  value.split("").some((character) => character.charCodeAt(0) > 0x7f);

function shouldProbeUnicodeCaseVariants(left: string, right: string): boolean {
  if (!hasNonAscii(left) && !hasNonAscii(right)) {
    return false;
  }
  const lowercaseEquivalent = left.toLowerCase() === right.toLowerCase();
  const uppercaseEquivalent = left.toUpperCase() === right.toUpperCase();
  return (
    uppercaseEquivalent ||
    (lowercaseEquivalent && Array.from(left).length === Array.from(right).length)
  );
}

function areMissingSuffixAliases(params: {
  left: string;
  right: string;
  parentDevice: string;
  parentInode: string;
  parentRealPath: string;
}): boolean {
  if (params.left === params.right) {
    return true;
  }
  const leftSegments = params.left.split(path.sep);
  const rightSegments = params.right.split(path.sep);
  if (
    leftSegments.length !== rightSegments.length ||
    [...leftSegments, ...rightSegments].some(
      (segment) => !segment || segment === "." || segment === "..",
    )
  ) {
    return false;
  }
  const suffixPair = [params.left, params.right].toSorted();
  const cacheKey = JSON.stringify([
    params.parentDevice,
    params.parentInode,
    params.parentRealPath,
    ...suffixPair,
  ]);
  const cached = missingSuffixAliasCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  let aliases: boolean | undefined;
  let cause: unknown;
  try {
    aliases = probePathSuffixAliasesSync({
      directory: params.parentRealPath,
      left: params.left,
      right: params.right,
      maxDepth: leftSegments.length,
      shouldProbeCaseVariants: shouldProbeUnicodeCaseVariants,
    });
  } catch (error) {
    cause = error;
  }
  if (aliases === undefined) {
    throw new Error(
      `Cannot determine whether database paths alias under ${JSON.stringify(params.parentRealPath)}: ${JSON.stringify(params.left)} and ${JSON.stringify(params.right)}. Check directory access and retry.`,
      { cause },
    );
  }
  missingSuffixAliasCache.set(cacheKey, aliases);
  return aliases;
}

// Two all-ASCII missing suffixes alias only when they are equal ignoring ASCII
// case. Otherwise they differ in segment count, or some segment pair differs in
// more than ASCII case, where probePathSuffixAliasesSync answers false without
// probing (shouldProbeUnicodeCaseVariants is false for two ASCII names). The
// index buckets such suffixes by this key so N missing siblings cost N
// comparisons, not N*N/2.
//
// A suffix gets no key, and is compared with every group under its parent as
// before, when it has a non-ASCII character or when fs-safe would refuse it.
// fs-safe validates both suffixes of every equal-depth pair before comparing
// them (reserved Windows device names, ":" and dot-only segments on Windows,
// NUL, over-long suffixes) and the comparison surfaces that error. Asking it
// to compare the suffix with itself runs that same validator once, without
// touching the disk, so an unsupported suffix is still rejected by its first
// equal-depth comparison instead of being skipped by a bucket.
function missingSuffixAsciiKey(suffix: string, parentRealPath: string): string | undefined {
  if (hasNonAscii(suffix)) {
    return undefined;
  }
  try {
    probePathSuffixAliasesSync({
      directory: parentRealPath,
      left: suffix,
      right: suffix,
      maxDepth: suffix.split(path.sep).length,
    });
  } catch {
    return undefined;
  }
  return suffix.toLowerCase();
}

type MissingParentGroups = {
  all: number[];
  nonAscii: number[];
  byAsciiKey: Map<string, number[]>;
};

// Both lists hold group indexes in creation order; keep that order so the
// first matching group is the one a scan of every group would find.
function mergeGroupIndexes(left: readonly number[], right: readonly number[]): number[] {
  const merged: number[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length || rightIndex < right.length) {
    if (
      rightIndex >= right.length ||
      (leftIndex < left.length && left[leftIndex]! < right[rightIndex]!)
    ) {
      merged.push(left[leftIndex++]!);
    } else {
      merged.push(right[rightIndex++]!);
    }
  }
  return merged;
}

function anchorDatabasePathWithoutNormalizing(pathname: string): string {
  const platformPath = path.sep === "\\" ? pathname.replaceAll("/", "\\") : pathname;
  if (path.isAbsolute(platformPath)) {
    return platformPath;
  }
  if (path.sep === "\\") {
    const driveRelative = /^([A-Za-z]:)(.*)$/u.exec(platformPath);
    if (driveRelative) {
      const driveBase = path.resolve(`${driveRelative[1]}.`);
      return driveRelative[2]
        ? `${driveBase}${driveBase.endsWith(path.sep) ? "" : path.sep}${driveRelative[2]}`
        : driveBase;
    }
  }
  const cwd = process.cwd();
  return `${cwd}${cwd.endsWith(path.sep) ? "" : path.sep}${platformPath}`;
}

function resolveAgentDatabasePathIdentity(pathname: string): AgentDatabasePathIdentity {
  const lexicalPath = anchorDatabasePathWithoutNormalizing(pathname);
  try {
    const realPath = realpathSync.native(lexicalPath);
    const stat = statSync(realPath, { bigint: true });
    return {
      lexicalPath,
      realPath,
      device: stat.dev.toString(),
      inode: stat.ino.toString(),
    };
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
    const rootPath = path.parse(lexicalPath).root;
    const observed = resolvePathPrefixSync(
      rootPath + lexicalPath.slice(rootPath.length).split(path.sep).filter(Boolean).join(path.sep),
    );
    const parentRealPath = observed.existingPath;
    const parentStat = statSync(parentRealPath, { bigint: true });
    return {
      lexicalPath,
      parentDevice: parentStat.dev.toString(),
      parentInode: parentStat.ino.toString(),
      parentRealPath,
      unresolvedSuffix: observed.unresolvedSegments.join(path.sep),
    };
  }
}

function areSameAgentDatabasePathIdentities(
  leftIdentity: AgentDatabasePathIdentity,
  rightIdentity: AgentDatabasePathIdentity,
): boolean {
  if (leftIdentity.lexicalPath === rightIdentity.lexicalPath) {
    return true;
  }
  if ("realPath" in leftIdentity) {
    return (
      "realPath" in rightIdentity &&
      (leftIdentity.realPath === rightIdentity.realPath ||
        (leftIdentity.device === rightIdentity.device &&
          leftIdentity.inode === rightIdentity.inode))
    );
  }
  return (
    !("realPath" in rightIdentity) &&
    leftIdentity.parentDevice === rightIdentity.parentDevice &&
    leftIdentity.parentInode === rightIdentity.parentInode &&
    areMissingSuffixAliases({
      left: leftIdentity.unresolvedSuffix,
      right: rightIdentity.unresolvedSuffix,
      parentDevice: leftIdentity.parentDevice,
      parentInode: leftIdentity.parentInode,
      parentRealPath: leftIdentity.parentRealPath,
    })
  );
}

export function createOpenClawAgentDatabasePathMatcher(
  observations: readonly AgentDatabasePathIdentity[] = [],
): {
  (left: string, right: string): boolean;
  capture(pathname: string): void;
  observations(): AgentDatabasePathIdentity[];
  createIndex(): (pathname: string) => string;
  isCurrent(): boolean;
} {
  const identities = new Map<string, AgentDatabasePathIdentity>(
    observations.map((identity) => [identity.lexicalPath, identity]),
  );
  const resolveIdentity = (pathname: string): AgentDatabasePathIdentity => {
    const lexicalPath = anchorDatabasePathWithoutNormalizing(pathname);
    const cached = identities.get(lexicalPath);
    if (cached) {
      return cached;
    }
    const identity = resolveAgentDatabasePathIdentity(lexicalPath);
    identities.set(lexicalPath, identity);
    return identity;
  };
  return Object.assign(
    (left: string, right: string) =>
      areSameAgentDatabasePathIdentities(resolveIdentity(left), resolveIdentity(right)),
    {
      capture(pathname: string) {
        resolveIdentity(pathname);
      },
      observations: () => [...identities.values()],
      createIndex() {
        const keys = new Map<string, string>();
        const groups: AgentDatabasePathIdentity[] = [];
        const fileGroups = new Map<string, number>();
        const realPathGroups = new Map<string, number>();
        const missingParentGroups = new Map<string, MissingParentGroups>();
        return (pathname: string) => {
          const identity = resolveIdentity(pathname);
          const cached = keys.get(identity.lexicalPath);
          if (cached !== undefined) {
            return cached;
          }
          let group: number | undefined;
          if ("realPath" in identity) {
            const fileKey = `${identity.device}:${identity.inode}`;
            const fileGroup = fileGroups.get(fileKey);
            const realPathGroup = realPathGroups.get(identity.realPath);
            group =
              fileGroup === undefined
                ? realPathGroup
                : realPathGroup === undefined
                  ? fileGroup
                  : Math.min(fileGroup, realPathGroup);
            if (group === undefined) {
              group = groups.push(identity) - 1;
              fileGroups.set(fileKey, group);
              realPathGroups.set(identity.realPath, group);
            }
          } else {
            const parentKey = `${identity.parentDevice}:${identity.parentInode}`;
            let parent = missingParentGroups.get(parentKey);
            if (!parent) {
              parent = { all: [], nonAscii: [], byAsciiKey: new Map() };
              missingParentGroups.set(parentKey, parent);
            }
            const asciiKey = missingSuffixAsciiKey(
              identity.unresolvedSuffix,
              identity.parentRealPath,
            );
            const candidates =
              asciiKey === undefined
                ? parent.all
                : mergeGroupIndexes(parent.byAsciiKey.get(asciiKey) ?? [], parent.nonAscii);
            group = candidates.find((index) =>
              areSameAgentDatabasePathIdentities(groups[index]!, identity),
            );
            if (group === undefined) {
              group = groups.push(identity) - 1;
              parent.all.push(group);
              if (asciiKey === undefined) {
                parent.nonAscii.push(group);
              } else {
                const keyed = parent.byAsciiKey.get(asciiKey);
                if (keyed) {
                  keyed.push(group);
                } else {
                  parent.byAsciiKey.set(asciiKey, [group]);
                }
              }
            }
          }
          const key = groups[group]!.lexicalPath;
          keys.set(identity.lexicalPath, key);
          return key;
        };
      },
      isCurrent() {
        for (const previous of identities.values()) {
          const current = resolveAgentDatabasePathIdentity(previous.lexicalPath);
          if (!isDeepStrictEqual(previous, current)) {
            return false;
          }
        }
        return true;
      },
    },
  );
}

export function isSameOpenClawAgentDatabasePath(left: string, right: string): boolean {
  return areSameAgentDatabasePathIdentities(
    resolveAgentDatabasePathIdentity(left),
    resolveAgentDatabasePathIdentity(right),
  );
}

export function includesOpenClawAgentDatabasePath(
  paths: readonly string[],
  target: string,
  samePath = isSameOpenClawAgentDatabasePath,
): boolean {
  return paths.some((pathname) => {
    try {
      return samePath(pathname, target);
    } catch {
      return false;
    }
  });
}

function canonicalPathForRegistryBoundary(pathname: string): string {
  const identity = resolveAgentDatabasePathIdentity(pathname);
  if ("realPath" in identity) {
    return identity.realPath;
  }
  const unresolvedSegments = identity.unresolvedSuffix.split(path.sep);
  return unresolvedSegments.includes("..")
    ? identity.parentRealPath
    : path.join(identity.parentRealPath, ...unresolvedSegments);
}

export function isPersistentOpenClawAgentDatabasePath(
  pathname: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const lexicalCandidate = path.resolve(pathname);
  const lexicalImportsDir = path.join(path.resolve(resolveStateDir(env)), "imports");
  if (isPathInside(lexicalImportsDir, lexicalCandidate)) {
    return false;
  }
  const candidate = canonicalPathForRegistryBoundary(pathname);
  const stateDir = canonicalPathForRegistryBoundary(resolveStateDir(env));
  const importsDir = canonicalPathForRegistryBoundary(path.join(stateDir, "imports"));
  return !isPathInside(importsDir, candidate);
}
