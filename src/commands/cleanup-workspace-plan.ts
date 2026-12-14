import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { listAgentIds, resolveEffectiveAgentDir } from "../agents/agent-scope-config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { listSqliteTargetCandidatePathsForSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import { listConfiguredSessionStoreAgentIds } from "../config/sessions/targets-configured-agents.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isMissingPathError } from "../infra/errors.js";
import { resolveGatewayLockPaths } from "../infra/gateway-lock.js";
import { realpathViaExistingPrefix } from "../infra/path-containment.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { shortenHomeInString } from "../utils.js";

export type RetainedWorkspaceState = {
  stateDir: string;
  configPath: string;
  includedPaths?: readonly string[];
  oauthDir: string;
  cfg: OpenClawConfig;
};

async function resolvePath(target: string): Promise<string> {
  const resolved = await realpathViaExistingPrefix(target);
  if (!resolved) {
    throw new Error(
      `Cannot verify ${shortenHomeInString(target)} before workspace removal. Restore access or repair its links, then retry.`,
    );
  }
  return resolved;
}

async function capturePath(target: string) {
  // Raw link targets can require a directory before traversing "..". Keep that
  // spelling until the dependency walk has protected each traversed entry.
  const requested = path.isAbsolute(target) ? target : path.resolve(target);
  const parent = await resolvePath(path.dirname(requested));
  const entry = path.join(parent, path.basename(requested));
  const stat = await fs.lstat(entry, { bigint: true }).catch((error: unknown) => {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  });
  return { requested, parent, entry, stat };
}

type WorkspacePath = Awaited<ReturnType<typeof capturePath>>;
type WorkspaceMetadata = WorkspacePath & { removalEntry: string } & (
    | { scope: "workspace"; target: string }
    | { scope: "alias" }
  );

async function assertPathCurrent(previous: WorkspacePath, retained = false): Promise<void> {
  const current = await capturePath(retained ? previous.requested : previous.entry);
  // Approved metadata writes may create or checkpoint ordinary SQLite sidecars.
  // Directory and link identities still bind the protected path's resolution.
  const bindIdentity =
    !retained ||
    previous.stat?.isDirectory() ||
    previous.stat?.isSymbolicLink() ||
    current.stat?.isSymbolicLink();
  if (
    current.entry !== previous.entry ||
    (bindIdentity &&
      (current.stat?.dev !== previous.stat?.dev ||
        current.stat?.ino !== previous.stat?.ino ||
        current.stat?.mode !== previous.stat?.mode))
  ) {
    throw new Error(
      `Workspace cleanup path changed: ${shortenHomeInString(previous.requested)}. Retry after other filesystem operations finish.`,
    );
  }
}

async function retainedPaths(state: RetainedWorkspaceState, activeLockPaths: readonly string[]) {
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: state.stateDir,
    OPENCLAW_CONFIG_PATH: state.configPath,
  };
  const cfg = state.cfg;
  const locks = resolveGatewayLockPaths(env);
  const agentDirs = listAgentIds(cfg).map((id) => resolveEffectiveAgentDir(cfg, id, { env }));
  const registered = await inspectOpenClawRegisteredAgentDatabases({
    env,
    includeIncompatibleSchemaVersions: true,
  });
  const databases = [
    resolveOpenClawStateSqlitePath(env),
    ...registered.map((entry) => entry.path),
    ...listConfiguredSessionStoreAgentIds(cfg).flatMap((agentId) =>
      listSqliteTargetCandidatePathsForSessionStorePath(
        resolveSessionStorePathCore(cfg.session?.store, { agentId, env }),
        agentId,
      ),
    ),
  ];
  return [
    { target: state.stateDir, subtree: false },
    { target: state.configPath, subtree: false },
    ...(state.includedPaths ?? []).map((target) => ({ target, subtree: false })),
    ...[locks.configLockPath, locks.stateLockPath, locks.ownerLockPath, ...activeLockPaths].map(
      (target) => ({ target, subtree: false }),
    ),
    ...[
      state.oauthDir,
      path.dirname(resolveOpenClawStateSqlitePath(env)),
      path.join(state.stateDir, "agents"),
      ...agentDirs,
    ].map((target) => ({
      target,
      subtree: true,
    })),
    ...databases.flatMap(resolveSqliteDatabaseFilePaths).map((target) => ({
      target,
      subtree: false,
    })),
  ];
}

export async function prepareWorkspaceRemoval(
  workspaceDirs: readonly string[],
  retainedState: RetainedWorkspaceState,
  activeLockPaths: readonly string[] = [],
) {
  const protectedEntries = new Set<string>();
  const protectedSubtrees = new Set<string>();
  const retainedIdentities = new Map<string, WorkspacePath>();
  const pending = await retainedPaths(retainedState, activeLockPaths);
  const visited = new Set<string>();
  for (const { target, subtree } of pending) {
    const key = `${subtree}:${target}`;
    if (visited.has(key)) {
      continue;
    }
    visited.add(key);
    const identity = await capturePath(target);
    const resolved = await resolvePath(target);
    protectedEntries.add(resolved);
    if (subtree) {
      protectedSubtrees.add(identity.entry);
      protectedSubtrees.add(resolved);
    }
    // A retained path can depend on intermediate aliases even when its final
    // referent is elsewhere. Deleting one of those entries breaks the path.
    for (let current = identity.requested; ; current = path.dirname(current)) {
      const dependency = await capturePath(current);
      protectedEntries.add(dependency.entry);
      retainedIdentities.set(dependency.requested, dependency);
      if (dependency.stat?.isSymbolicLink()) {
        const linkTarget = await fs.readlink(dependency.entry);
        pending.push({
          target: path.isAbsolute(linkTarget)
            ? linkTarget
            : `${path.dirname(dependency.entry)}${path.sep}${linkTarget}`,
          subtree: false,
        });
      }
      if (current === path.dirname(current)) {
        break;
      }
    }
  }
  const workspaces = await Promise.all(
    workspaceDirs.map(async (dir) => {
      const workspace = await capturePath(dir);
      // Final links can be unlinked even when their target loops or is unreadable.
      // Only a resolved target can authorize metadata cleanup elsewhere.
      const target = workspace.stat?.isSymbolicLink()
        ? await realpathViaExistingPrefix(workspace.entry)
        : workspace.entry;
      return { ...workspace, target };
    }),
  );
  for (const workspace of workspaces) {
    const containsRetained = [...protectedEntries].some((target) =>
      isPathInside(workspace.entry, target),
    );
    const removesRetainedSubtree = [...protectedSubtrees].some((target) =>
      isPathInside(target, workspace.entry),
    );
    if (containsRetained || removesRetainedSubtree) {
      throw new Error(
        `Cannot remove workspace ${shortenHomeInString(workspace.requested)} because it contains retained OpenClaw state or is part of retained agent data. Move the workspace outside the retained data before retrying.`,
      );
    }
  }
  const selected = workspaces.filter(
    (workspace, index) =>
      workspaces.findIndex((other) => other.requested === workspace.requested) === index,
  );
  // A real directory already covers selected descendants; a link does not.
  const removals = workspaces.filter(
    (workspace, index) =>
      !workspaces.some(
        (other, otherIndex) =>
          otherIndex !== index &&
          ((other.entry === workspace.entry && otherIndex < index) ||
            (other.entry !== workspace.entry &&
              other.stat?.isDirectory() &&
              isPathInside(other.entry, workspace.entry))),
      ),
  );
  // A selected link keeps target metadata only when the complete batch keeps
  // that target. Preserve every configured spelling for legacy marker hashes.
  const metadata = selected.flatMap<WorkspaceMetadata>((workspace) => {
    const target = workspace.target;
    const removal =
      target &&
      removals.find(
        (candidate) =>
          !candidate.stat?.isSymbolicLink() &&
          (candidate.entry === target ||
            (candidate.stat?.isDirectory() && isPathInside(candidate.entry, target))),
      );
    if (removal && target) {
      return [{ ...workspace, target, scope: "workspace", removalEntry: removal.entry }];
    }
    if (!workspace.stat?.isSymbolicLink()) {
      return [];
    }
    const aliasRemoval = removals.find(
      (candidate) =>
        candidate.entry === workspace.entry ||
        (candidate.stat?.isDirectory() && isPathInside(candidate.entry, workspace.entry)),
    );
    if (!aliasRemoval) {
      throw new Error("Selected workspace alias has no filesystem removal owner.");
    }
    return [{ ...workspace, scope: "alias", removalEntry: aliasRemoval.entry }];
  });
  return {
    workspaces: removals,
    metadata,
    async assertMetadataCurrent() {
      for (const workspace of metadata) {
        if (workspace.scope === "alias") {
          continue;
        }
        const target = await resolvePath(workspace.requested);
        if (!isPathInside(target, workspace.target) || !isPathInside(workspace.target, target)) {
          throw new Error(
            `Workspace metadata path changed: ${shortenHomeInString(workspace.requested)}. Retry after other filesystem operations finish.`,
          );
        }
      }
    },
    async assertCurrent(workspace?: WorkspacePath) {
      const affected = workspace
        ? workspaces.filter(
            (candidate) =>
              candidate.entry === workspace.entry ||
              (workspace.stat?.isDirectory() && isPathInside(workspace.entry, candidate.entry)),
          )
        : workspaces;
      for (const identity of retainedIdentities.values()) {
        await assertPathCurrent(identity, true);
      }
      for (const identity of affected) {
        await assertPathCurrent(identity);
      }
    },
  };
}
