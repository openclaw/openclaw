import fsSync from "node:fs";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { safeRealpathSync } from "@openclaw/fs-safe/path";
import {
  readGitMetadataDirectories,
  readGitObjectStorageDependencies,
  readGitWorktreeAdministrations,
  type GitObjectStorageDependencies,
  type GitWorktreeAdministration,
} from "../../infra/git-root.js";
import { requestGitWorkerEffect } from "../../infra/git-worker-context.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { groupPluginRecords as groupRecords } from "../../plugins/record-groups.js";
import { indexWorktreePaths } from "./gc-dependencies.js";
import type {
  GitWorktreeOperations,
  WorktreeEvictionCandidate,
  WorktreeEvictionReason,
} from "./git-worktree-operations.js";
import { commandError, listGitWorktrees, requireGit, requireGitBuffer, runGit } from "./git.js";
import { worktreeGitRoot } from "./source-root.js";

// Both object IDs are immutable; new branch/default commits invalidate their entry.
const classifications = new Map<string, WorktreeEvictionReason>();
const upstreamPatchIds = new Map<string, string>();
const oversizedRanges = new Map<string, Set<string>>();
const UPSTREAM_PATCH_ID_LIMIT = 8192;
const patchFlags = ["--binary", "--no-ext-diff", "--no-textconv"];
function gitOptions(root: string, storage = readGitMetadataDirectories(root)) {
  if (!storage) {
    throw new Error(`Git metadata is unavailable for ${root}`);
  }
  return {
    // Native commands and filesystem inspection must target the same recorded repository.
    env: {
      GIT_DIR: storage.gitDir,
      GIT_COMMON_DIR: storage.commonDir,
      GIT_WORK_TREE: undefined,
      GIT_OBJECT_DIRECTORY: path.join(storage.commonDir, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
    },
    maxOutputBytes: 64 * 1024 * 1024,
    terminateOnOutputLimit: true,
  };
}

function dependencyInspectionBudget() {
  const started = performance.now();
  return () => {
    if (performance.now() - started >= 5_000) {
      throw new Error("Worktree dependency inspection exceeded its 5-second budget; retry cleanup");
    }
  };
}

function checkoutKey(checkout: string, verifiedRoots?: ReadonlySet<string>) {
  const resolved = verifiedRoots?.has(checkout)
    ? checkout
    : (safeRealpathSync(checkout) ?? path.resolve(checkout));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function administrationInventory(commonDir: string, assertBudget: () => void) {
  const inventory = readGitWorktreeAdministrations(commonDir, assertBudget);
  const byCheckout = groupRecords(inventory.entries, (entry) => {
    assertBudget();
    return checkoutKey(entry.checkoutPath);
  });
  return { ...inventory, byCheckout };
}

export function readWorktreeSourceDependencies(
  input: GitWorktreeOperations["worktree.eviction-source"]["input"],
): GitWorktreeOperations["worktree.eviction-source"]["output"] {
  const assertBudget = dependencyInspectionBudget();
  const sourceStorage = readGitMetadataDirectories(input.sourceRoot, assertBudget);
  let complete = sourceStorage !== undefined;
  const requiredPaths = new Set([
    ...input.requiredPaths,
    input.sourceRoot,
    checkoutKey(input.sourceRoot),
    input.commonDir,
    ...(sourceStorage?.paths ?? []),
  ]);
  const additionalStorage = (input.sourceRoots ?? []).map((root) => {
    const storage = readGitMetadataDirectories(root, assertBudget);
    requiredPaths.add(root);
    requiredPaths.add(checkoutKey(root));
    for (const dependency of storage?.paths ?? []) {
      requiredPaths.add(dependency);
    }
    return storage;
  });
  for (const commonDir of new Set([
    input.commonDir,
    sourceStorage?.commonDir,
    ...additionalStorage.map((storage) => storage?.commonDir),
  ])) {
    if (!commonDir) {
      continue;
    }
    const objects = readGitObjectStorageDependencies(commonDir, assertBudget);
    complete &&= objects.complete;
    for (const dependency of objects.paths) {
      requiredPaths.add(dependency);
    }
  }
  const repositories = new Map<string, ReturnType<typeof readGitMetadataDirectories>>();
  const inventories = new Map<string, ReturnType<typeof administrationInventory>>();
  const ownedPaths: Array<{ id: string; path: string }> = [];
  for (const record of input.records) {
    assertBudget();
    ownedPaths.push(record, { id: record.id, path: checkoutKey(record.path) });
    if (!record.repoRoot) {
      continue;
    }
    if (!repositories.has(record.repoRoot)) {
      repositories.set(record.repoRoot, readGitMetadataDirectories(record.repoRoot, assertBudget));
    }
    const storage = repositories.get(record.repoRoot);
    if (storage && !inventories.has(storage.commonDir)) {
      inventories.set(storage.commonDir, administrationInventory(storage.commonDir, assertBudget));
    }
    // Unknown victim metadata cannot authorize native removal; purge rechecks that boundary.
    const administrations = storage ? inventories.get(storage.commonDir) : undefined;
    for (const entry of administrations?.byCheckout.get(checkoutKey(record.path)) ?? []) {
      ownedPaths.push(
        { id: record.id, path: entry.adminPath },
        { id: record.id, path: entry.physicalAdminPath },
      );
    }
  }
  const ancestors = indexWorktreePaths(ownedPaths);
  const worktreeIds = new Set<string>();
  for (const required of requiredPaths) {
    assertBudget();
    for (const id of ancestors(required)) {
      worktreeIds.add(id);
    }
  }
  return { worktreeIds: [...worktreeIds], ownedPaths, complete };
}

export async function prepareWorktreeEvictionRepositories(
  repoRoots: string[],
  includeHeads = true,
): Promise<GitWorktreeOperations["worktree.eviction-repositories"]["output"]> {
  const repositories: GitWorktreeOperations["worktree.eviction-repositories"]["output"] = [];
  for (const repoRoot of repoRoots) {
    const repository: (typeof repositories)[number] = {
      repoRoot,
      commonDir: readGitMetadataDirectories(repoRoot)?.commonDir,
      heads: {},
    };
    if (includeHeads) {
      try {
        repository.defaultHead = await defaultBranchHead(repoRoot);
        if (repository.defaultHead) {
          // Native inventory resolves symbolic and reftable HEADs once per repository.
          for (const checkout of await listGitWorktrees(repoRoot, gitOptions(repoRoot))) {
            if (checkout.head && !/^0+$/u.test(checkout.head)) {
              repository.heads[path.resolve(checkout.path)] = checkout.head;
            }
          }
        }
      } catch {
        await requestGitWorkerEffect({ type: "worktree.assert-current", input: {} });
      }
    }
    repositories.push(repository);
  }
  return repositories;
}

async function defaultBranchHead(repoRoot: string): Promise<string | undefined> {
  const remoteHead = await runGit(
    repoRoot,
    ["rev-parse", "--verify", "refs/remotes/origin/HEAD^{commit}"],
    gitOptions(repoRoot),
  );
  if (remoteHead.code === 0) {
    return remoteHead.stdout.trim();
  }
  const remote = await runGit(
    repoRoot,
    ["config", "--get", "remote.origin.url"],
    gitOptions(repoRoot),
  );
  // An unavailable remote default cannot turn an arbitrary local branch into
  // proof of landing. Local-only repositories use their primary checkout HEAD.
  return remote.code === 1
    ? await requireGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"], gitOptions(repoRoot))
    : undefined;
}

async function historyPatchIds(
  repoRoot: string,
  revisions: string[],
  options: Parameters<typeof requireGitBuffer>[2],
) {
  const input = await requireGitBuffer(
    repoRoot,
    ["log", "--format=medium", "--no-abbrev-commit", "-p", ...patchFlags, ...revisions],
    options,
  );
  return requireGit(repoRoot, ["patch-id", "--stable"], { ...options, input });
}

async function hasUpstreamPatches(
  repoRoot: string,
  range: string,
  patchIds: string[],
  options: ReturnType<typeof gitOptions>,
): Promise<boolean> {
  const rangeKey = `${repoRoot}:${range}`;
  const oversized = oversizedRanges.get(rangeKey);
  if (oversized) {
    return patchIds.every((id) => oversized.has(id));
  }
  const history = await requireGit(
    repoRoot,
    ["rev-list", "--reverse", "--no-merges", range],
    options,
  );
  const commits = history ? history.split("\n") : [];
  if (commits.length > UPSTREAM_PATCH_ID_LIMIT) {
    // Keep the existing range reuse when a single range would churn the commit cache.
    const output = await historyPatchIds(repoRoot, ["--no-merges", range], options);
    const ids = new Set(output.match(/^\S+/gmu));
    oversizedRanges.set(rangeKey, ids);
    pruneMapToMaxSize(oversizedRanges, 64);
    return patchIds.every((id) => ids.has(id));
  }
  const key = (commit: string) => `${repoRoot}:${commit}`;
  const missing = commits.filter((commit) => !upstreamPatchIds.has(key(commit)));
  if (missing.length > 0) {
    const output = await historyPatchIds(repoRoot, ["--no-walk=unsorted", "--stdin"], {
      ...options,
      input: missing.join("\n") + "\n",
    });
    const ids = new Map(
      output.split("\n").map((line) => {
        const [id, commit] = line.split(" ");
        return [commit, id] as const;
      }),
    );
    // Cache empty commits too. Insert older misses first so pruning favors recent history.
    for (const commit of missing) {
      upstreamPatchIds.set(key(commit), ids.get(commit) ?? "");
    }
  }
  const landed = patchIds.every((id) =>
    commits.some((commit) => upstreamPatchIds.get(key(commit)) === id),
  );
  pruneMapToMaxSize(upstreamPatchIds, UPSTREAM_PATCH_ID_LIMIT);
  return landed;
}

async function classifyBranch(
  repoRoot: string,
  head: string,
  upstream: string,
): Promise<WorktreeEvictionReason> {
  const cacheKey = `${repoRoot}:${head}:${upstream}`;
  const cached = classifications.get(cacheKey);
  if (cached) {
    return cached;
  }
  const options = gitOptions(repoRoot);
  const ancestor = await runGit(repoRoot, ["merge-base", "--is-ancestor", head, upstream], options);
  let reason: WorktreeEvictionReason = "idle-age";
  if (ancestor.code === 0) {
    reason = "merged";
  } else if (ancestor.code === 1) {
    const base = await requireGit(repoRoot, ["merge-base", head, upstream], options);
    const cherry = await requireGit(repoRoot, ["cherry", upstream, head], options);
    if (cherry.trim() && !cherry.split("\n").some((line) => line.startsWith("+"))) {
      reason = "squashed";
    } else {
      // git cherry compares individual commits; a multi-commit squash needs the
      // complete branch delta compared with each landed default-branch patch.
      const input = await requireGitBuffer(repoRoot, ["diff", ...patchFlags, base, head], options);
      const patchIds = (
        await requireGit(repoRoot, ["patch-id", "--stable"], { ...options, input })
      ).match(/^\S+/gmu);
      if (
        patchIds &&
        (await hasUpstreamPatches(repoRoot, `${base}..${upstream}`, patchIds, options))
      ) {
        reason = "squashed";
      }
    }
  } else {
    throw commandError("git merge-base --is-ancestor", ancestor);
  }
  classifications.set(cacheKey, reason);
  pruneMapToMaxSize(classifications, 8192);
  return reason;
}

export async function classifyWorktreeEvictions(
  records: GitWorktreeOperations["worktree.eviction-classify"]["input"]["records"],
): Promise<WorktreeEvictionCandidate[]> {
  const candidates: WorktreeEvictionCandidate[] = [];
  for (const record of records) {
    let reason: WorktreeEvictionReason = "idle-age";
    try {
      const { head, defaultHead: upstream } = record;
      if (head && upstream) {
        reason = await classifyBranch(worktreeGitRoot(record), head, upstream);
        if (reason === "idle-age" && record.mergedHeads?.some((landed) => landed.sha === head)) {
          const remote = await runGit(
            worktreeGitRoot(record),
            ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${record.branch}`],
            gitOptions(worktreeGitRoot(record)),
          );
          if (remote.code === 1) {
            for (const landed of record.mergedHeads) {
              if (landed.sha !== head || !landed.mergeCommitSha) {
                continue;
              }
              const merged = await runGit(
                worktreeGitRoot(record),
                ["merge-base", "--is-ancestor", landed.mergeCommitSha, upstream],
                gitOptions(worktreeGitRoot(record)),
              );
              if (merged.code === 0) {
                reason = "squashed";
                break;
              }
            }
          }
        }
      }
    } catch {
      // Unreadable, moved and missing Git state still participate in age eviction.
      // A cancelled host refuses this effect instead of silently losing authority.
      await requestGitWorkerEffect({ type: "worktree.assert-current", input: {} });
    }
    candidates.push({ id: record.id, reason });
  }
  return candidates;
}

/** The host holds the registry removal claim and joins this write without cancellation. */
export async function purgeWorktreeCheckout(
  record: GitWorktreeOperations["worktree.eviction-purge"]["input"]["record"],
  live: GitWorktreeOperations["worktree.eviction-purge"]["input"]["live"],
): Promise<void> {
  const checkout = path.resolve(record.path);
  const source = path.resolve(worktreeGitRoot(record));
  const stat = fsSync.lstatSync(checkout, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error(
      "Managed worktree checkout is not a directory; repair its path before eviction",
    );
  }
  const physicalCheckout = stat ? fsSync.realpathSync.native(checkout) : checkout;
  const sourceStorage = readGitMetadataDirectories(source);
  const registrations = sourceStorage
    ? await listGitWorktrees(source, gitOptions(source, sourceStorage)).catch(() => [])
    : [];
  const primary = registrations[0]?.path;
  const assertBudget = dependencyInspectionBudget();
  const readAdministration = (
    storage: ReturnType<typeof readGitMetadataDirectories>,
    verifiedRoots: ReadonlySet<string>,
    verifiedDirectories: ReadonlySet<string>,
  ) => {
    if (!storage) {
      return undefined;
    }
    const inventory = readGitWorktreeAdministrations(
      storage.commonDir,
      assertBudget,
      verifiedDirectories,
    );
    const target = checkoutKey(checkout);
    const matches = inventory.entries.filter((entry) => {
      assertBudget();
      return checkoutKey(entry.checkoutPath, verifiedRoots) === target;
    });
    if (!inventory.complete || matches.length > 1) {
      throw new Error("Managed worktree administration is unavailable or ambiguous; retry cleanup");
    }
    return matches[0];
  };
  const targets = [{ path: checkout, physicalPath: physicalCheckout, stat, physicalStat: stat }];
  const assertTargetsCurrent = () => {
    for (const target of targets) {
      const current = fsSync.lstatSync(target.path, { bigint: true, throwIfNoEntry: false });
      const physical = current ? fsSync.statSync(target.path, { bigint: true }) : undefined;
      if (
        target.stat
          ? !current ||
            current.dev !== target.stat.dev ||
            current.ino !== target.stat.ino ||
            physical?.dev !== target.physicalStat?.dev ||
            physical?.ino !== target.physicalStat?.ino ||
            fsSync.realpathSync.native(target.path) !== target.physicalPath
          : current !== undefined
      ) {
        throw new Error("Managed worktree purge target changed; retry cleanup");
      }
    }
  };
  const others = live.filter((candidate) => candidate.id !== record.id);
  const roots = [...new Set([source, ...others.map((candidate) => candidate.repoRoot)])];
  const contains = (target: string) => {
    return targets.some(({ physicalPath }) => {
      const relative = path.relative(physicalPath, target);
      return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      );
    });
  };
  const fenced = new Set<string>();
  let admitted = false;
  let initialCensus = true;
  let administration: GitWorktreeAdministration | undefined;
  let deletionStorage: ReturnType<typeof readGitMetadataDirectories>;
  for (;;) {
    await yieldTurn();
    // A fresh worker census follows every snapshot/fence await; no cached absence
    // authorizes deletion, and a slow volume defers before any destructive action.
    assertTargetsCurrent();
    const objects = new Map<string, GitObjectStorageDependencies>();
    const objectDependencies = (storage: ReturnType<typeof readGitMetadataDirectories>) => {
      if (!storage) {
        return undefined;
      }
      let dependencies = objects.get(storage.commonDir);
      if (!dependencies) {
        dependencies = readGitObjectStorageDependencies(storage.commonDir, assertBudget);
        objects.set(storage.commonDir, dependencies);
      }
      return dependencies;
    };
    const repositories = new Map<
      string,
      {
        physicalRoot: string;
        storage: ReturnType<typeof readGitMetadataDirectories>;
        objects: GitObjectStorageDependencies | undefined;
      }
    >();
    for (const root of roots) {
      const storage = readGitMetadataDirectories(root, assertBudget);
      repositories.set(root, {
        physicalRoot: storage?.physicalRoot ?? safeRealpathSync(root) ?? root,
        storage,
        objects: objectDependencies(storage),
      });
      assertBudget();
    }
    const currentSource = repositories.get(source)!;
    // Only exact physical roots from this pass can satisfy a backlink lookup.
    // Relative backlinks and aliases still go through native administration resolution.
    const verifiedRoots = new Set<string>();
    const verifiedDirectories = new Set<string>();
    const checkouts = others.map((candidate) => {
      const storage = readGitMetadataDirectories(candidate.path, assertBudget);
      if (storage) {
        verifiedRoots.add(storage.physicalRoot);
        verifiedDirectories.add(storage.gitDir);
      }
      return { candidate, storage };
    });
    const currentAdministration = readAdministration(
      currentSource.storage,
      verifiedRoots,
      verifiedDirectories,
    );
    if (initialCensus) {
      // The first census establishes the removal target as well as checking its
      // dependencies. Later passes read the whole inventory again after each effect.
      initialCensus = false;
      administration = currentAdministration;
      if (administration) {
        targets.push({
          path: administration.adminPath,
          physicalPath: administration.physicalAdminPath,
          stat: fsSync.lstatSync(administration.adminPath, { bigint: true }),
          physicalStat: fsSync.statSync(administration.adminPath, { bigint: true }),
        });
      }
    } else if (
      currentAdministration?.adminPath !== administration?.adminPath ||
      currentAdministration?.physicalAdminPath !== administration?.physicalAdminPath
    ) {
      throw new Error("Managed worktree purge administration changed; retry cleanup");
    }
    deletionStorage = currentSource.storage;
    if (contains(currentSource.physicalRoot)) {
      throw new Error("Managed worktree eviction cannot remove the source repository");
    }
    if (
      primary &&
      (path.resolve(primary) === checkout ||
        path.resolve(primary).startsWith(`${checkout}${path.sep}`))
    ) {
      throw new Error("Managed worktree eviction cannot remove the primary repository");
    }
    const checkoutStorage = readGitMetadataDirectories(checkout, assertBudget);
    // A standalone repository replacing the victim is still ordinary purgeable data.
    const checkoutCommonDir =
      checkoutStorage && path.relative(checkoutStorage.gitDir, checkoutStorage.commonDir) !== ""
        ? checkoutStorage.commonDir
        : undefined;
    const checkoutObjects = checkoutCommonDir ? objectDependencies(checkoutStorage) : undefined;
    if (
      [
        ...(currentSource.storage?.paths ?? []),
        checkoutCommonDir,
        ...(currentSource.objects?.paths ?? []),
        ...(checkoutObjects?.paths ?? []),
      ].some((directory) => directory !== undefined && contains(directory))
    ) {
      throw new Error(
        "Managed worktree eviction cannot remove its source Git metadata; relocate the shared Git directory outside the checkout first",
      );
    }
    if (currentSource.objects?.complete === false || checkoutObjects?.complete === false) {
      throw new Error(
        "Managed worktree source Git object dependencies are incomplete; repair its object storage before eviction",
      );
    }
    const unresolved: string[] = [];
    for (const { candidate, storage } of checkouts) {
      const repository = repositories.get(candidate.repoRoot)!;
      const physicalPath = storage?.physicalRoot ?? safeRealpathSync(candidate.path);
      const checkoutDependencies = objectDependencies(storage);
      if (
        [
          candidate.path,
          physicalPath,
          candidate.repoRoot,
          repository.physicalRoot,
          ...(repository.storage?.paths ?? []),
          ...(storage?.paths ?? []),
          ...(repository.objects?.paths ?? []),
          ...(checkoutDependencies?.paths ?? []),
        ].some((target) => target != null && contains(target))
      ) {
        throw new Error(
          `Worktree acquired a live checkout or repository dependency: ${candidate.id}; retry cleanup after that checkout retires`,
        );
      }
      if (
        (!repository.storage ||
          !storage ||
          !repository.objects?.complete ||
          !checkoutDependencies?.complete) &&
        !fenced.has(candidate.id)
      ) {
        unresolved.push(candidate.id);
      }
      assertBudget();
    }
    assertBudget();
    assertTargetsCurrent();
    if (unresolved.length === 0) {
      if (admitted) {
        break;
      }
      await requestGitWorkerEffect({ type: "worktree.eviction-admit", input: {} });
      admitted = true;
      continue;
    }
    await requestGitWorkerEffect({
      type: "worktree.eviction-fence",
      input: { worktreeIds: unresolved },
    });
    for (const id of unresolved) {
      fenced.add(id);
    }
  }
  if (administration) {
    // Two force flags deliberately override stale/foreign Git locks. The registry
    // removal claim, not a branch name or Git lock file, owns run exclusion.
    await requireGit(source, ["worktree", "remove", "--force", "--force", "--", checkout], {
      ...gitOptions(source, deletionStorage),
      killProcessTree: true,
      waitForExit: true,
    });
  } else if (stat) {
    // Git registration may already be missing. Delete only the host's claimed
    // checkout path; never prune shared metadata or delete a possibly moved branch.
    fsSync.rmSync(checkout, { recursive: true, force: true });
  }
}
