import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  listAgentEntries,
  listAgentIds,
  resolveEffectiveAgentDir,
  tryResolveConfiguredAgentWorkspaceDir,
} from "../agents/agent-scope-config.js";
import { resolveDefaultAgentWorkspaceDir } from "../agents/workspace-default.js";
import { listWorkspaceStateAliases } from "../agents/workspace-state-store.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { formatConfigIssueSummary } from "../config/issue-format.js";
import {
  expandSessionStoreAgentId,
  resolveSessionColdArchiveDirectory,
  resolveSessionStorePathCore,
} from "../config/sessions/paths.js";
import { listSqliteTargetCandidatePathsForSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import { listConfiguredSessionStoreAgentIds } from "../config/sessions/targets-configured-agents.js";
import type { ConfigValidationIssue, OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDaemonRuntimePinStorePath } from "../daemon/runtime-pin-paths.js";
import {
  resolveClientCredentialStorePath,
  resolveLegacyClientCredentialSources,
} from "../infra/client-credential-paths.js";
import { resolveGatewayDotEnvPath } from "../infra/dotenv-global-paths.js";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveGatewayLockPaths } from "../infra/gateway-lock.js";
import { realpathViaExistingPrefix } from "../infra/path-containment.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { resolveRetainedPluginResources } from "../plugins/manifest-backup-resources.js";
import { listSecretsDotEnvPaths } from "../secrets/storage-paths.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { resolveSkillLibraryRoot } from "../skills/library/paths.js";
import { resolveOpenClawAgentDatabaseDiscoveryPaths } from "../state/openclaw-agent-db-discovery-paths.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { shortenHomeInString } from "../utils.js";
import {
  admitRetainedConfigPaths,
  assertExpandedSessionStorePath,
} from "./cleanup-config-paths.js";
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
  env?: NodeJS.ProcessEnv;
  stateDir: string;
  configPath: string;
  includedPaths?: readonly string[];
  configIssues?: readonly ConfigValidationIssue[];
  authoredConfig?: OpenClawConfig;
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

type WorkspaceMetadata = CleanupPathEntry & { removalEntries: string[]; stateDirOnly: boolean } & (
    | { scope: "workspace"; target: string }
    | { scope: "alias"; dependencies?: PathDependencies; retainedWorkspaceEntry?: string }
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

type PathDependencies = Awaited<
  ReturnType<typeof collectCleanupPathDependencies>
>["inputs"][number];

function unresolvedParentsMayOverlap(
  input: PathDependencies,
  workspaces: readonly CleanupPathEntry[],
): boolean {
  const separator = path.sep === "\\" ? /[\\/]/u : path.sep;
  const unresolved = input.unresolved.map(({ target, frontier, rawSuffix }) => ({
    target,
    frontier,
    rawSuffix,
  }));
  if (input.resolution.kind === "unresolved") {
    const frontier = input.resolution;
    const target =
      [input.requested, ...input.links.map((link) => link.target)]
        .filter((candidate) => isCleanupEntryInside(frontier.prefix, candidate))
        .toSorted((left, right) => right.length - left.length)[0] ?? frontier.prefix;
    unresolved.push({ target, frontier, rawSuffix: target.slice(frontier.prefix.length) });
  }
  for (const { target, frontier, rawSuffix } of unresolved) {
    if (frontier.reason !== "parent-after-missing" && !rawSuffix.split(separator).includes("..")) {
      continue;
    }
    const anchor = input.entries
      .filter((entry) => entry.stat?.isDirectory() && isCleanupEntryInside(entry.requested, target))
      .toSorted((left, right) => right.requested.length - left.requested.length)[0];
    if (!anchor) {
      return true;
    }
    const tail = target.slice(anchor.requested.length).split(separator).filter(Boolean);
    let parents = tail.filter((part) => part === "..").length;
    if (frontier.reason === "parent-after-missing" && parents === 0) {
      return true;
    }
    const child = tail[0];
    if (
      parents &&
      child &&
      child !== ".." &&
      input.entries.some(
        (entry) =>
          entry.requested ===
            `${anchor.requested}${anchor.requested.endsWith(path.sep) ? "" : path.sep}${child}` &&
          !entry.stat &&
          entry.parent === anchor.entry,
      )
    ) {
      parents--;
    }
    let cone = anchor.entry;
    while (parents-- > 0) {
      const parent = path.dirname(cone);
      if (!input.entries.some((entry) => entry.entry === parent && entry.stat?.isDirectory())) {
        return true;
      }
      cone = parent;
    }
    if (
      workspaces.some(
        (workspace) =>
          isCleanupEntryInside(cone, workspace.entry) ||
          isCleanupEntryInside(workspace.entry, cone),
      )
    ) {
      return true;
    }
  }
  return false;
}

async function retainedPaths(
  state: RetainedWorkspaceState,
  env: NodeJS.ProcessEnv,
  activeLockPaths: readonly string[],
  workspaceDirs: readonly string[],
) {
  const cfg = state.cfg;
  if (
    !state.authoredConfig &&
    (Object.keys(cfg.secrets?.providers ?? {}).length ||
      cfg.session?.store ||
      cfg.agents?.defaults?.workspace ||
      cfg.plugins?.load?.paths?.length ||
      listAgentEntries(cfg).some((entry) => entry.agentDir || entry.workspace))
  ) {
    throw new Error(
      "Cannot verify authored retained paths before workspace removal. Restore readable configuration and includes, then retry.",
    );
  }
  const admitted = admitRetainedConfigPaths(state.authoredConfig ?? {});
  const locks = resolveGatewayLockPaths(env);
  const agents = listAgentIds(cfg).map((agentId) => ({
    agentId,
    agentDir: resolveEffectiveAgentDir(cfg, agentId, { env }),
  }));
  const agentDirs = agents.map(({ agentDir }) => agentDir);
  const registered = await inspectOpenClawRegisteredAgentDatabases({
    env,
    includeIncompatibleSchemaVersions: true,
  });
  const storeAgents =
    !admitted.sessionStore || admitted.sessionStore.includes("{agentId}")
      ? listConfiguredSessionStoreAgentIds(cfg)
      : [undefined];
  const storePaths = new Set(
    storeAgents.map((agentId) => {
      const store =
        admitted.sessionStore === undefined
          ? undefined
          : expandSessionStoreAgentId(admitted.sessionStore, agentId);
      if (store !== undefined) {
        assertExpandedSessionStorePath(store);
      }
      return resolveSessionStorePathCore(store, { agentId, env });
    }),
  );
  const sessionDatabases = [...storePaths].flatMap((storePath) => {
    try {
      // Retention covers every owner, including unregistered suffixes and sidecars.
      return listSqliteTargetCandidatePathsForSessionStorePath(storePath);
    } catch (error) {
      if (!hasErrnoCode(error, "EACCES") && !hasErrnoCode(error, "EPERM")) {
        throw error;
      }
      // Unlisted database aliases can retain files outside their directory.
      // Without complete discovery even apparently disjoint removal is unsafe.
      throw new Error(
        `Cannot verify retained session store ${shortenHomeInString(storePath)} before workspace removal. Restore read access to its directory, then retry.`,
        { cause: error },
      );
    }
  });
  const coldStorageDatabases = new Set([
    ...registered.map((entry) => entry.path),
    ...sessionDatabases,
    // The state owner also recognizes existing recovery stores without registry rows.
    ...agents.flatMap((agent) => resolveOpenClawAgentDatabaseDiscoveryPaths({ ...agent, env })),
  ]);
  const databases = [
    resolveOpenClawStateSqlitePath(env),
    resolveClientCredentialStorePath(env),
    resolveDaemonRuntimePinStorePath(env),
    ...coldStorageDatabases,
  ];
  const pluginResources = resolveRetainedPluginResources({
    config: cfg,
    env,
    stateDir: state.stateDir,
    workspaceDirs,
  });
  const pluginPaths = pluginResources.resources.flatMap((resource) =>
    (resource.scope === "state" ? [state.stateDir] : agentDirs).map((root) =>
      path.join(root, ...resource.relativePath.split("/")),
    ),
  );
  const dotEnvPaths = listSecretsDotEnvPaths(state);
  // Preserve the potential legacy env location; this does not establish Gateway HOME.
  const gatewayEnvPath = resolveGatewayDotEnvPath(
    path.join(state.stateDir, ".env"),
    path.dirname(state.stateDir),
  );
  const legacyCredentials = resolveLegacyClientCredentialSources(state.stateDir).flatMap(
    ({ sourcePath, claimPath, nativeClaimPath }) => [sourcePath, claimPath, nativeClaimPath],
  );
  return {
    coldStorageDatabases,
    warnings: pluginResources.diagnostics.map((diagnostic) => diagnostic.message),
    paths: [
      { target: state.stateDir, subtree: false },
      { target: state.configPath, subtree: false },
      ...(state.includedPaths ?? []).map((target) => ({ target, subtree: false })),
      ...[
        ...dotEnvPaths,
        ...(gatewayEnvPath ? [gatewayEnvPath] : []),
        ...legacyCredentials,
        ...admitted.secretPaths,
      ].map((target) => ({ target, subtree: false })),
      ...[locks.configLockPath, locks.stateLockPath, locks.ownerLockPath, ...activeLockPaths].map(
        (target) => ({ target, subtree: false }),
      ),
      ...[
        state.oauthDir,
        path.dirname(resolveOpenClawStateSqlitePath(env)),
        path.join(state.stateDir, "agents"),
        ...agentDirs,
        resolveSkillLibraryRoot(env),
        ...pluginPaths,
        ...[...coldStorageDatabases].map(resolveSessionColdArchiveDirectory),
      ].map((target) => ({
        target,
        subtree: true,
      })),
      ...databases
        .flatMap(resolveSqliteDatabaseFilePaths)
        .concat(pluginPaths.flatMap((target) => resolveSqliteDatabaseFilePaths(target).slice(1)))
        .map((target) => ({ target, subtree: false })),
    ],
  };
}

export async function prepareWorkspaceRemoval(
  workspaceDirs: readonly string[],
  retainedState: RetainedWorkspaceState,
  activeLockPaths: readonly string[] = [],
) {
  const sourceIssues = (retainedState.configIssues ?? []).filter(
    (issue) =>
      issue.errorCode === "CONFIG_READ_FAILED" || issue.errorCode === "CONFIG_SOURCE_INVALID",
  );
  if (!retainedState.authoredConfig && sourceIssues.length) {
    throw new Error(
      `Cannot verify retained configuration: ${formatConfigIssueSummary(sourceIssues)}. Restore readable configuration and includes, then retry workspace removal.`,
    );
  }
  const providerIssues = (retainedState.configIssues ?? []).filter((issue) => {
    const segments = issue.pathSegments ?? issue.path.split(".");
    return (
      segments[0] === "secrets" &&
      ((segments.length === 1 && !isRecord(retainedState.cfg.secrets)) ||
        segments[1] === "providers")
    );
  });
  if (providerIssues.length) {
    throw new Error(
      `Cannot verify retained secret providers: ${formatConfigIssueSummary(providerIssues)}. Fix these configuration fields and retry workspace removal.`,
    );
  }
  const protectedEntries = new Set<string>();
  const protectedSubtrees = new Set<string>();
  const retainedIdentities = new Map<string, CleanupPathEntry>();
  const unlistedLinks: CleanupUnlistedLink[] = [];
  // Pin this operation's paths without losing Windows case-insensitive lookups.
  const env = cloneEnvWithPlatformSemantics(retainedState.env ?? process.env);
  env.OPENCLAW_STATE_DIR = retainedState.stateDir;
  env.OPENCLAW_CONFIG_PATH = retainedState.configPath;
  const workspaces = await Promise.all(
    workspaceDirs.map(async (dir) => {
      const workspace = await captureCleanupPath(dir);
      const lookup = workspace.stat?.isSymbolicLink()
        ? (await collectCleanupPathDependencies([dir])).inputs[0]
        : undefined;
      const target = lookup
        ? lookup.resolution.kind === "resolved"
          ? lookup.resolution.path
          : undefined
        : workspace.entry;
      const cycle =
        lookup?.resolution.kind === "unresolved" && lookup.links.some((link) => link.cycle)
          ? lookup
          : undefined;
      return { ...workspace, target, cycle };
    }),
  );
  // A proven terminal cycle has no workspace directory to inspect. Unreadable or
  // merely over-limit chains remain discovery scopes and retain strict refusal.
  const cyclicScopes = new Set(
    workspaces
      .filter((workspace) => workspace.cycle)
      .flatMap((workspace) => [workspace.requested, workspace.entry]),
  );
  const sharedWorkspace =
    tryResolveConfiguredAgentWorkspaceDir(retainedState.cfg, env) ??
    resolveDefaultAgentWorkspaceDir(env);
  const discoveryScopes = [...new Set([...workspaceDirs, sharedWorkspace])].filter(
    (scope) => !cyclicScopes.has(scope),
  );
  const inventory = await retainedPaths(retainedState, env, activeLockPaths, discoveryScopes);
  const warnings = inventory.warnings;
  const retained = dedupeByKey(inventory.paths, ({ target, subtree }) => `${subtree}:${target}`);
  const dependencies = await collectCleanupPathDependencies(retained.map(({ target }) => target));
  // Runtime cold storage follows the physical database target. Derive from the
  // captured database resolution and keep its link identities for revalidation.
  const coldRoots = dedupeByKey(
    dependencies.inputs.flatMap((input) =>
      inventory.coldStorageDatabases.has(input.requested) && input.resolution.kind === "resolved"
        ? [{ target: resolveSessionColdArchiveDirectory(input.resolution.path), subtree: true }]
        : [],
    ),
    ({ target }) => target,
  ).filter(({ target }) => !retained.some((entry) => entry.subtree && entry.target === target));
  if (coldRoots.length) {
    const coldDependencies = await collectCleanupPathDependencies(
      coldRoots.map(({ target }) => target),
    );
    retained.push(...coldRoots);
    dependencies.inputs.push(...coldDependencies.inputs);
  }
  for (const [index, input] of dependencies.inputs.entries()) {
    const identity = input.entries.find((entry) => entry.requested === input.requested);
    for (const link of input.links) {
      if (link.kind === "unlisted") {
        unlistedLinks.push(link);
      }
    }
    for (const dependency of input.entries) {
      protectedEntries.add(dependency.entry);
      // Derived cold roots must not replace the database facts that selected them.
      if (!retainedIdentities.has(dependency.requested)) {
        retainedIdentities.set(dependency.requested, dependency);
      }
    }
    if (retained[index]!.subtree && identity) {
      protectedSubtrees.add(identity.entry);
    }
    if (input.unresolved.length || input.resolution.kind !== "resolved") {
      const recordedPaths = input.unresolved.flatMap(({ target, frontier }) => [
        target,
        frontier.prefix,
      ]);
      const intersectsRemoval = workspaces.some(
        (workspace) =>
          [input.requested, ...recordedPaths].some((target) =>
            isCleanupEntryInside(workspace.entry, target),
          ) ||
          (retained[index]!.subtree && isCleanupEntryInside(input.requested, workspace.entry)),
      );
      if (intersectsRemoval || unresolvedParentsMayOverlap(input, workspaces)) {
        throw new Error(
          `Cannot verify ${shortenHomeInString(input.requested)} before workspace removal. Use the exact on-disk entry spelling, restore access or repair its links, then retry.`,
        );
      }
      warnings.push(
        `Could not fully resolve retained resource ${shortenHomeInString(input.requested)}; only captured paths were protected.`,
      );
      continue;
    }
    protectedEntries.add(input.resolution.path);
    if (retained[index]!.subtree) {
      protectedSubtrees.add(input.resolution.path);
    }
  }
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
        owners.push({
          ...workspace,
          requested,
          scope: "alias",
          stateDirOnly: false,
          removalEntries: [aliasRemoval.entry],
          retainedWorkspaceEntry: requested === workspace.entry ? undefined : workspace.entry,
        });
      }
    }
    if (removal && target) {
      owners.push({
        ...workspace,
        target,
        scope: "workspace",
        stateDirOnly: false,
        removalEntries: [removal.entry],
      });
    }
    return owners;
  });
  const registeredAliases = await listWorkspaceStateAliases({ env });
  for (const alias of registeredAliases) {
    let captured: CleanupPathEntry;
    let aliasDependencies: PathDependencies;
    try {
      captured = await captureCleanupPath(alias.workspacePath);
      aliasDependencies = (await collectCleanupPathDependencies([alias.workspacePath])).inputs[0]!;
    } catch {
      continue;
    }
    const owners = removals.filter(
      (candidate) =>
        aliasDependencies.entries.some(
          (entry) =>
            sameEntry(candidate.entry, entry.entry) ||
            (candidate.stat?.isDirectory() && isCleanupEntryInside(candidate.entry, entry.entry)),
        ) ||
        aliasDependencies.links.some(
          (link) => link.kind === "unlisted" && cleanupEntryMayRemoveUnlistedLink(candidate, link),
        ),
    );
    if (owners.length) {
      metadata.push({
        ...captured,
        scope: "alias",
        // A profile registry owns its local claims, not historical roots outside it.
        stateDirOnly: true,
        dependencies: aliasDependencies,
        removalEntries: owners.map((owner) => owner.entry),
        retainedWorkspaceEntry: captured.requested === captured.entry ? undefined : captured.entry,
      });
    }
  }
  const metadataByPath = new Map<string, WorkspaceMetadata>();
  for (const entry of metadata) {
    const key = `${entry.scope}:${entry.requested}`;
    const previous = metadataByPath.get(key);
    if (previous) {
      entry.removalEntries = [...new Set([...previous.removalEntries, ...entry.removalEntries])];
      // An explicitly selected spelling retains its independently established scope.
      entry.stateDirOnly &&= previous.stateDirOnly;
    }
    metadataByPath.set(key, entry);
  }
  const uniqueMetadata = [...metadataByPath.values()];
  const assertCycleCurrent = async (successfulRemovals?: ReadonlySet<string>) => {
    const removed = (entry: string) =>
      removals.some(
        (removal) =>
          successfulRemovals?.has(removal.entry) &&
          (entry === removal.entry ||
            (removal.stat?.isDirectory() && isCleanupEntryInside(removal.entry, entry))),
      );
    const assertAbsent = async (entry: string) => {
      try {
        await fs.lstat(entry);
      } catch (error) {
        if (hasErrnoCode(error, "ENOENT")) {
          return;
        }
        throw error;
      }
      throw new Error(`Workspace cycle path changed after removal: ${shortenHomeInString(entry)}.`);
    };
    for (const workspace of workspaces) {
      if (!workspace.cycle || removed(workspace.entry)) {
        continue;
      }
      for (const entry of workspace.cycle.entries) {
        if (removed(entry.entry)) {
          await assertAbsent(entry.entry);
        } else {
          await assertPathCurrent(entry);
        }
      }
      for (const link of workspace.cycle.links) {
        const entry = link.kind === "named" ? link.entry : link.lookup;
        if (removed(entry)) {
          await assertAbsent(entry);
        } else if (link.kind === "unlisted") {
          await assertCleanupUnlistedLinkCurrent(link);
        } else if ((await fs.readlink(entry)) !== link.rawTarget) {
          throw new Error(`Workspace cycle link changed: ${shortenHomeInString(entry)}.`);
        }
      }
    }
  };
  const assertAliasCurrent = async (alias: Extract<WorkspaceMetadata, { scope: "alias" }>) => {
    await assertPathCurrent(alias, true);
    for (const dependency of alias.dependencies?.entries ?? []) {
      await assertPathCurrent(dependency, true);
    }
    for (const link of alias.dependencies?.links ?? []) {
      if (link.kind === "unlisted") {
        await assertCleanupUnlistedLinkCurrent(link);
      }
    }
  };
  return {
    warnings,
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
    async assertCurrent(workspace?: CleanupPathEntry, successfulRemovals?: ReadonlySet<string>) {
      await assertCycleCurrent(successfulRemovals);
      for (const alias of uniqueMetadata) {
        if (
          alias.scope === "alias" &&
          !alias.removalEntries.some((entry) => successfulRemovals?.has(entry)) &&
          (!workspace || alias.removalEntries.includes(workspace.entry))
        ) {
          await assertAliasCurrent(alias);
        }
      }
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
