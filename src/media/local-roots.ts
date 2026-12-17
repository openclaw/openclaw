import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveEffectiveToolFsRootExpansionAllowed } from "../agents/tool-fs-policy.js";
import { resolveDeliveryQueueMediaDir, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { resolveConfigDir } from "../utils.js";
import { resolveLocalMediaPath } from "./local-media-path.js";

let cachedPreferredTmpDir: string | undefined;

function resolveCanonicalRoot(root: string): string {
  return resolvePathViaExistingAncestorSync(path.resolve(root));
}

function buildMediaLocalRoots(stateDir: string, configDir: string): string[] {
  const resolvedStateDir = path.resolve(stateDir);
  const resolvedConfigDir = path.resolve(configDir);
  cachedPreferredTmpDir ||= resolvePreferredOpenClawTmpDir();
  return Array.from(
    new Set([
      cachedPreferredTmpDir,
      path.join(resolvedConfigDir, "media"),
      path.join(resolvedStateDir, "media"),
      resolveDeliveryQueueMediaDir(resolvedStateDir),
      path.join(resolvedStateDir, "canvas"),
      path.join(resolvedStateDir, "workspace"),
      path.join(resolvedStateDir, "sandboxes"),
    ]),
  );
}

export function getDefaultMediaLocalRoots(): readonly string[] {
  return buildMediaLocalRoots(resolveStateDir(), resolveConfigDir());
}

function filterSharedMediaLocalRoots(
  roots: readonly string[],
  context: { resolvedStateDir: string; sessionWorkspaceDir?: string },
): string[] {
  const sandboxesDir = resolveCanonicalRoot(path.join(context.resolvedStateDir, "sandboxes"));
  const workspaceDir = resolveCanonicalRoot(path.join(context.resolvedStateDir, "workspace"));
  const sessionWorkspaceDir = context.sessionWorkspaceDir
    ? resolveCanonicalRoot(context.sessionWorkspaceDir)
    : undefined;
  const validSessionWorkspaceDir =
    sessionWorkspaceDir !== undefined && !isPathInside(sessionWorkspaceDir, sandboxesDir)
      ? sessionWorkspaceDir
      : undefined;
  const overlaps = (sharedDir: string, root: string): boolean =>
    isPathInside(sharedDir, root) || isPathInside(root, sharedDir);
  const filtered: string[] = [];
  for (const root of roots) {
    const resolvedRoot = resolveCanonicalRoot(root);
    const withinSessionWorkspace =
      validSessionWorkspaceDir !== undefined &&
      isPathInside(validSessionWorkspaceDir, resolvedRoot);
    if (overlaps(sandboxesDir, resolvedRoot) && !withinSessionWorkspace) {
      continue;
    }
    if (
      sessionWorkspaceDir !== undefined &&
      overlaps(workspaceDir, resolvedRoot) &&
      !withinSessionWorkspace
    ) {
      continue;
    }
    filtered.push(resolvedRoot);
  }
  return filtered;
}

export function getSessionSafeDefaultMediaLocalRoots(
  sessionWorkspaceDir?: string,
): readonly string[] {
  return filterSharedMediaLocalRoots(getDefaultMediaLocalRoots(), {
    resolvedStateDir: path.resolve(resolveStateDir()),
    sessionWorkspaceDir,
  });
}

export function getAgentScopedMediaLocalRoots(
  cfg: OpenClawConfig,
  agentId?: string,
  sessionWorkspaceDir?: string,
): readonly string[] {
  const stateDir = resolveStateDir();
  const resolvedStateDir = path.resolve(stateDir);
  const roots = filterSharedMediaLocalRoots(buildMediaLocalRoots(stateDir, resolveConfigDir()), {
    resolvedStateDir,
    sessionWorkspaceDir,
  });
  const normalizedAgentId = normalizeOptionalString(agentId);
  const workspaceDir =
    normalizeOptionalString(sessionWorkspaceDir) ??
    (normalizedAgentId ? resolveAgentWorkspaceDir(cfg, normalizedAgentId) : undefined);
  if (!workspaceDir) {
    return roots;
  }
  const normalizedWorkspaceDir = resolveCanonicalRoot(workspaceDir);
  if (normalizedWorkspaceDir === resolveCanonicalRoot(path.join(resolvedStateDir, "sandboxes"))) {
    return roots;
  }
  if (!roots.includes(normalizedWorkspaceDir)) {
    roots.push(normalizedWorkspaceDir);
  }
  return roots;
}

export function appendLocalMediaParentRoots(
  roots: readonly string[],
  mediaSources?: readonly string[],
): string[] {
  const appended = uniqueStrings(roots.map((root) => path.resolve(root)));
  for (const source of mediaSources ?? []) {
    const localPath = resolveLocalMediaPath(source);
    if (!localPath) {
      continue;
    }
    const parentDir = path.dirname(localPath);
    if (parentDir === path.parse(parentDir).root) {
      continue;
    }
    const normalizedParent = resolveCanonicalRoot(parentDir);
    if (!appended.includes(normalizedParent)) {
      appended.push(normalizedParent);
    }
  }
  return appended;
}

export function getAgentScopedMediaLocalRootsForSources(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  mediaSources?: readonly string[];
  sessionWorkspaceDir?: string;
  workspaceOnly?: boolean;
}): readonly string[] {
  const roots = getAgentScopedMediaLocalRoots(
    params.cfg,
    params.agentId,
    params.sessionWorkspaceDir,
  );
  if (!resolveEffectiveToolFsRootExpansionAllowed(params)) {
    return roots;
  }
  const expanded = appendLocalMediaParentRoots(roots, params.mediaSources);
  const addedParents = expanded.filter((root) => !roots.includes(root));
  const confinedParents = filterSharedMediaLocalRoots(addedParents, {
    resolvedStateDir: path.resolve(resolveStateDir()),
    sessionWorkspaceDir: params.sessionWorkspaceDir,
  });
  if (confinedParents.length === addedParents.length) {
    return expanded;
  }
  return Array.from(new Set([...roots, ...confinedParents]));
}
