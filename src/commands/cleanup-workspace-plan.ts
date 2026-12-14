import path from "node:path";
import { listAgentIds, resolveEffectiveAgentDir } from "../agents/agent-scope-config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { listSqliteTargetCandidatePathsForSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import { listConfiguredSessionStoreAgentIds } from "../config/sessions/targets-configured-agents.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayLockPaths } from "../infra/gateway-lock.js";
import { realpathViaExistingPrefix } from "../infra/path-containment.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { shortenHomeInString } from "../utils.js";
import {
  assertCleanupUnlistedLinkCurrent,
  captureCleanupPath,
  cleanupEntryMayRemoveUnlistedLink,
  collectCleanupPathDependencies,
  isCleanupEntryInside,
  type CleanupPathEntry,
  type CleanupUnlistedLink,
} from "./cleanup-path-dependencies.js";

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
      `Cannot verify ${shortenHomeInString(target)} before workspace removal. Use the exact on-disk entry spelling, restore access or repair its links, then retry.`,
    );
  }
  return resolved;
}

type WorkspaceMetadata = CleanupPathEntry & { removalEntry: string } & (
    | { scope: "workspace"; target: string }
    | { scope: "alias" }
  );

function sameEntry(left: string, right: string): boolean {
  return left === right;
}

async function assertPathCurrent(previous: CleanupPathEntry, retained = false): Promise<void> {
  const current = await captureCleanupPath(retained ? previous.requested : previous.entry);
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
  const retainedIdentities = new Map<string, CleanupPathEntry>();
  const unlistedLinks: CleanupUnlistedLink[] = [];
  const retained = dedupeByKey(
    await retainedPaths(retainedState, activeLockPaths),
    ({ target, subtree }) => `${subtree}:${target}`,
  );
  const dependencies = await collectCleanupPathDependencies(retained.map(({ target }) => target));
  for (const [index, input] of dependencies.inputs.entries()) {
    if (input.unresolved.length || input.resolution.kind !== "resolved") {
      throw new Error(
        `Cannot verify ${shortenHomeInString(input.requested)} before workspace removal. Use the exact on-disk entry spelling, restore access or repair its links, then retry.`,
      );
    }
    const identity = input.entries.find((entry) => entry.requested === input.requested);
    const resolved = input.resolution.path;
    protectedEntries.add(resolved);
    if (retained[index]!.subtree) {
      if (identity) {
        protectedSubtrees.add(identity.entry);
      }
      protectedSubtrees.add(resolved);
    }
    for (const link of input.links) {
      if (link.kind === "unlisted") {
        unlistedLinks.push(link);
      }
    }
    for (const dependency of input.entries) {
      protectedEntries.add(dependency.entry);
      retainedIdentities.set(dependency.requested, dependency);
    }
  }
  const workspaces = await Promise.all(
    workspaceDirs.map(async (dir) => {
      const workspace = await captureCleanupPath(dir);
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
      isCleanupEntryInside(workspace.entry, target),
    );
    const removesRetainedSubtree = [...protectedSubtrees].some((target) =>
      isCleanupEntryInside(target, workspace.entry),
    );
    const mayRemoveUnlistedLink = unlistedLinks.some((link) =>
      cleanupEntryMayRemoveUnlistedLink(workspace, link),
    );
    if (containsRetained || removesRetainedSubtree || mayRemoveUnlistedLink) {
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
          ((sameEntry(other.entry, workspace.entry) && otherIndex < index) ||
            (!sameEntry(other.entry, workspace.entry) &&
              other.stat?.isDirectory() &&
              isCleanupEntryInside(other.entry, workspace.entry))),
      ),
  );
  // Alias retirement follows its unlink independently of target removal, which
  // can fail separately. Keep every spelling for lexical legacy marker hashes.
  const metadata = selected.flatMap<WorkspaceMetadata>((workspace) => {
    const target = workspace.target;
    const removal =
      target &&
      removals.find(
        (candidate) =>
          !candidate.stat?.isSymbolicLink() &&
          (candidate.entry === target ||
            (candidate.stat?.isDirectory() && isCleanupEntryInside(candidate.entry, target))),
      );
    const owners: WorkspaceMetadata[] = [];
    if (workspace.stat?.isSymbolicLink()) {
      const aliasRemoval = removals.find(
        (candidate) =>
          sameEntry(candidate.entry, workspace.entry) ||
          (candidate.stat?.isDirectory() && isCleanupEntryInside(candidate.entry, workspace.entry)),
      );
      if (!aliasRemoval) {
        throw new Error("Selected workspace alias has no filesystem removal owner.");
      }
      for (const requested of new Set([workspace.requested, workspace.entry])) {
        owners.push({ ...workspace, requested, scope: "alias", removalEntry: aliasRemoval.entry });
      }
    }
    if (removal && target) {
      owners.push({ ...workspace, target, scope: "workspace", removalEntry: removal.entry });
    }
    return owners;
  });
  const uniqueMetadata = dedupeByKey(metadata, ({ scope, requested }) => `${scope}:${requested}`);
  return {
    workspaces: removals,
    metadata: uniqueMetadata,
    async assertMetadataCurrent() {
      for (const workspace of uniqueMetadata) {
        if (workspace.scope === "alias") {
          continue;
        }
        const target = await resolvePath(workspace.requested);
        if (
          !isCleanupEntryInside(target, workspace.target) ||
          !isCleanupEntryInside(workspace.target, target)
        ) {
          throw new Error(
            `Workspace metadata path changed: ${shortenHomeInString(workspace.requested)}. Retry after other filesystem operations finish.`,
          );
        }
      }
    },
    async assertCurrent(workspace?: CleanupPathEntry) {
      const affected = workspace
        ? workspaces.filter(
            (candidate) =>
              candidate.entry === workspace.entry ||
              (workspace.stat?.isDirectory() &&
                isCleanupEntryInside(workspace.entry, candidate.entry)),
          )
        : workspaces;
      for (const identity of retainedIdentities.values()) {
        await assertPathCurrent(identity, true);
      }
      for (const link of unlistedLinks) {
        await assertCleanupUnlistedLinkCurrent(link);
      }
      for (const identity of affected) {
        await assertPathCurrent(identity);
      }
    },
  };
}
