import nodePath from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { readObjectPath } from "../shared/dot-path.js";
import { isRecord } from "../utils.js";
import {
  INCLUDE_KEY,
  isInternalIncludeWriteTarget,
  type ConfigIncludeOwnership,
} from "./includes.js";
import { normalizeConfigIoDeps, resolveConfigIncludesForRead } from "./io.read-helpers.js";
import { resolvePersistCandidateForWrite } from "./io.write-prepare.js";
import {
  resolveConfigSizeBaselineBytes,
  resolveConfigWriteBlockingReasons,
  resolveConfigWriteSuspiciousReasons,
} from "./io.write-safety.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.openclaw.js";

export type IncludeWriteBoundary = {
  boundaryPath: readonly string[];
  includePath: string;
};

export type ChangedConfigPaths = {
  paths: readonly (readonly string[])[];
  rootChanged: boolean;
};

function collectInto(
  base: unknown,
  next: unknown,
  prefix: readonly string[],
  output: string[][],
): void {
  if (isDeepStrictEqual(base, next)) {
    return;
  }
  if (!isRecord(base) || !isRecord(next)) {
    output.push([...prefix]);
    return;
  }
  for (const key of new Set([...Object.keys(base), ...Object.keys(next)])) {
    collectInto(
      Object.hasOwn(base, key) ? base[key] : undefined,
      Object.hasOwn(next, key) ? next[key] : undefined,
      [...prefix, key],
      output,
    );
  }
}

export function collectChangedConfigPaths(base: unknown, next: unknown): ChangedConfigPaths {
  const paths: string[][] = [];
  collectInto(base, next, [], paths);
  const rootChanged = paths.some((entry) => entry.length === 0);
  return { paths: rootChanged ? [] : paths, rootChanged };
}

export function getLegacyTopLevelIncludeBoundary(params: {
  snapshot: ConfigFileSnapshot;
  changed: ChangedConfigPaths;
}): IncludeWriteBoundary | null {
  if (!isRecord(params.snapshot.parsed) || params.changed.rootChanged) {
    return null;
  }
  const topLevelKeys = new Set(
    params.changed.paths.map((changedPath) => changedPath[0]).filter((key) => key !== undefined),
  );
  if (topLevelKeys.size !== 1) {
    return null;
  }
  const key = expectDefined([...topLevelKeys][0], "changed top-level key at 0");
  const authoredSection = params.snapshot.parsed[key];
  if (!isRecord(authoredSection)) {
    return null;
  }
  const includeValue = authoredSection[INCLUDE_KEY];
  if (Object.keys(authoredSection).length !== 1 || typeof includeValue !== "string") {
    return null;
  }

  const rootDir = nodePath.dirname(params.snapshot.path);
  return {
    boundaryPath: [key],
    includePath: nodePath.normalize(
      nodePath.isAbsolute(includeValue) ? includeValue : nodePath.resolve(rootDir, includeValue),
    ),
  };
}

function isPathPrefix(prefix: readonly string[], candidate: readonly string[]): boolean {
  return (
    prefix.length <= candidate.length &&
    prefix.every((segment, index) => segment === candidate[index])
  );
}

function pathsEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

function pathTouchesAgentRoster(path: readonly string[]): boolean {
  return [
    ["agents", "entries"],
    ["agents", "list"],
  ].some((rosterPath) => isPathPrefix(path, rosterPath) || isPathPrefix(rosterPath, path));
}

function isKeyedAgentEntryPath(path: readonly string[]): boolean {
  return path.length === 3 && path[0] === "agents" && path[1] === "entries";
}

function isSoleOwner(entry: ConfigIncludeOwnership): boolean {
  return entry.kind === "single" && !entry.hasSiblingOverrides;
}

export function resolveIncludeWriteBoundary(params: {
  provenance: readonly ConfigIncludeOwnership[] | undefined;
  changed: ChangedConfigPaths;
}): IncludeWriteBoundary | null {
  const provenance = params.provenance;
  if (!provenance || params.changed.rootChanged || params.changed.paths.length === 0) {
    return null;
  }
  if (provenance.some((entry) => entry.path.length === 0)) {
    return null;
  }
  const targets = provenance.flatMap(
    (entry) => entry.targetPaths ?? (entry.targetPath ? [entry.targetPath] : []),
  );
  const canonicalTargets = new Map(
    [...new Set(targets)].map((target) => [target, resolvePathViaExistingAncestorSync(target)]),
  );
  let best: IncludeWriteBoundary | null = null;
  for (const entry of provenance) {
    if (!isSoleOwner(entry) || !entry.targetPath || entry.hasArrayAncestor) {
      continue;
    }
    const enclosingMerges = provenance.some(
      (candidate) =>
        candidate !== entry &&
        candidate.path.length <= entry.path.length &&
        isPathPrefix(candidate.path, entry.path) &&
        !isSoleOwner(candidate),
    );
    if (enclosingMerges) {
      continue;
    }
    const containsDeeperInclude = provenance.some(
      (candidate) =>
        candidate !== entry &&
        candidate.path.length > entry.path.length &&
        isPathPrefix(entry.path, candidate.path),
    );
    if (containsDeeperInclude) {
      continue;
    }
    if (!params.changed.paths.every((changedPath) => isPathPrefix(entry.path, changedPath))) {
      continue;
    }
    const canonicalTarget = canonicalTargets.get(entry.targetPath);
    const sharedTarget = provenance.some(
      (candidate) =>
        !pathsEqual(candidate.path, entry.path) &&
        (candidate.targetPaths ?? (candidate.targetPath ? [candidate.targetPath] : [])).some(
          (target) => canonicalTargets.get(target) === canonicalTarget,
        ),
    );
    if (sharedTarget) {
      continue;
    }
    if (entry.path.length > (best?.boundaryPath.length ?? 0)) {
      best = { boundaryPath: entry.path, includePath: entry.targetPath };
    }
  }
  return best;
}

export function resolveKeyedAgentEntryIncludePreservation(params: {
  configPath: string;
  provenance: readonly ConfigIncludeOwnership[] | undefined;
}): { includePaths: readonly (readonly string[])[] } | null {
  const provenance = params.provenance;
  if (!provenance) {
    return null;
  }
  const rosterOwnership = provenance.filter((entry) => pathTouchesAgentRoster(entry.path));
  if (
    rosterOwnership.length === 0 ||
    rosterOwnership.some((entry) => !isKeyedAgentEntryPath(entry.path))
  ) {
    return null;
  }

  const includePaths: string[][] = [];
  for (const entry of rosterOwnership) {
    if (
      rosterOwnership.filter((candidate) => pathsEqual(candidate.path, entry.path)).length !== 1
    ) {
      return null;
    }
    const boundary = resolveIncludeWriteBoundary({
      provenance,
      changed: { paths: [[...entry.path, "$value"]], rootChanged: false },
    });
    if (
      !boundary ||
      !pathsEqual(boundary.boundaryPath, entry.path) ||
      boundary.includePath !== entry.targetPath ||
      !isInternalIncludeWriteTarget({
        configPath: params.configPath,
        includePath: boundary.includePath,
      })
    ) {
      return null;
    }
    includePaths.push([...entry.path]);
  }
  return { includePaths };
}

export function canRepairMainConfig(
  snapshot: ConfigFileSnapshot,
  nextConfig: OpenClawConfig,
): boolean {
  const { parsed, path: configPath, sourceConfig, includeProvenance: provenance } = snapshot;
  const { paths } = collectChangedConfigPaths(sourceConfig, nextConfig);
  const pick = (root: unknown) => paths.map((path) => readObjectPath(root, path, "bounded"));
  const keyed = resolveKeyedAgentEntryIncludePreservation({ configPath, provenance });
  const deps = normalizeConfigIoDeps({ configPath, observe: false });
  try {
    const written = resolvePersistCandidateForWrite({
      ...snapshot,
      inputBasis: { kind: "source", config: sourceConfig },
      nextConfig,
      rootAuthoredConfig: parsed,
      keyedAgentEntryIncludePaths: keyed?.includePaths,
      persistCanonicalAgentRoster: true,
    });
    const reloaded = resolveConfigIncludesForRead(written, configPath, deps);
    const suspicious = resolveConfigWriteSuspiciousReasons({
      existsBefore: snapshot.exists,
      unreadableBefore: snapshot.readError != null,
      sizeBaselineBytes: resolveConfigSizeBaselineBytes({ raw: snapshot.raw }),
      nextBytes: resolveConfigSizeBaselineBytes({ raw: JSON.stringify(written) }),
      hasMetaBefore: sourceConfig.meta !== undefined,
      gatewayModeBefore: sourceConfig.gateway?.mode ?? null,
      gatewayModeAfter: nextConfig.gateway?.mode ?? null,
    });
    const authored = pick(parsed);
    const owned = pick(sourceConfig).every((v, i) => v === undefined || authored[i] !== undefined);
    const writable = resolveConfigWriteBlockingReasons(suspicious).length === 0;
    return writable && owned && isDeepStrictEqual(pick(reloaded), pick(nextConfig));
  } catch {
    return false;
  }
}
