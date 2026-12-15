import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveStateDir } from "../../config/state-dir.js";
import { appendGitConfig } from "../../infra/git-maintenance-env.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import { commandError, listGitWorktrees, requireGit, runGit, worktreePathExists } from "./git.js";
import { readPendingWorktrees } from "./pending-slots.js";
import { readRegistryWorktrees } from "./registry-read.js";
import { resolveRegisteredRepository, type ResolvedRepository } from "./repository-paths.js";

const log = createSubsystemLogger("worktrees");

// A create or import touches the backing repository first; cleanup leaves recent ones alone.
const UNUSED_GRACE_MS = 60 * 60 * 1000;

// Overrides must reach the source-side upload-pack: Git drops `-c` and GIT_CONFIG_COUNT for
// local transports, so they ride in the upload-pack command instead.
const UPLOAD_PACK = [
  "git",
  "-c core.hooksPath=/dev/null",
  "-c core.fsmonitor=false",
  "-c core.alternateRefsCommand=true",
  "-c uploadpack.allowAnySHA1InWant=true",
  "upload-pack",
].join(" ");

// Backing repositories live at `<sha256>/<source folder name>`; initializations run beside them.
const HASH_DIRECTORY = /^[0-9a-f]{64}$/u;

/** True while the user's repository still has a branch copy published from `root`. */
async function keepsBranchCopies(root: string): Promise<boolean> {
  const copies = await readBranchCopies(root);
  if (copies.size === 0) {
    return false;
  }
  const sourceRoot = (
    await runGit(root, ["config", "--get", LOCAL_WORKTREE_SOURCE_CONFIG_KEY])
  ).stdout.replace(/\n$/u, "");
  const listed =
    sourceRoot && (await worktreePathExists(sourceRoot))
      ? await runGit(sourceRoot, ["for-each-ref", "--format=%(refname)", "refs/heads/openclaw/"])
      : { code: 0, stdout: "" };
  if (listed.code !== 0) {
    return true;
  }
  const present = new Set(listed.stdout.split("\n"));
  return [...copies.keys()].some((branch) => present.has(`refs/heads/${branch}`));
}

function sourcesParent(env: NodeJS.ProcessEnv): string {
  return path.join(resolveStateDir(env), "worktree-sources", "local");
}

function backingRoot(parent: string, sourceRepoRoot: string): string {
  // Keeping the source folder name as the last segment keeps existing labels readable.
  return path.join(
    parent,
    sha256Hex(sourceRepoRoot),
    path.basename(sourceRepoRoot) || "repository",
  );
}

async function existingParent(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return await fs.realpath(sourcesParent(env)).catch(() => undefined);
}

/** Bases imported from the user's repository by commit, which that repository has. */
export const LOCAL_WORKTREE_IMPORT_REF_PREFIX = "refs/imports/";

/** Names the user's repository in its backing repository's own config. */
export const LOCAL_WORKTREE_SOURCE_CONFIG_KEY = "openclaw.sourceRoot";

/** The Gateway-owned backing repository for `sourceRepoRoot`, when one exists. */
export async function existingLocalWorktreeSourceBacking(
  env: NodeJS.ProcessEnv,
  sourceRepoRoot: string,
): Promise<string | undefined> {
  const parent = await existingParent(env);
  const root = parent ? backingRoot(parent, sourceRepoRoot) : undefined;
  return root && (await worktreePathExists(root)) ? root : undefined;
}

/** True when a recorded worktree repository is `sourceRepoRoot` or its Gateway-owned backing repository. */
export async function isWorktreeRepositoryForSource(
  env: NodeJS.ProcessEnv,
  recordRepoRoot: string,
  sourceRepoRoot: string,
): Promise<boolean> {
  if (recordRepoRoot === sourceRepoRoot) {
    return true;
  }
  const parent = await existingParent(env);
  return parent !== undefined && recordRepoRoot === backingRoot(parent, sourceRepoRoot);
}

/** Returns a matcher for recorded repositories that are Gateway-owned backing repositories. */
export async function readLocalWorktreeSourceMatcher(
  env: NodeJS.ProcessEnv,
): Promise<(repoRoot: string) => boolean> {
  const parent = await existingParent(env);
  return (repoRoot) => parent !== undefined && path.dirname(path.dirname(repoRoot)) === parent;
}

/**
 * Session branches and their commits live in the backing repository; the user's copy is only a
 * view. A base that names a session branch, or a commit only the backing repository has,
 * resolves there. The backing repository has no other local branches.
 */
export async function resolveSessionBranchRepository(
  env: NodeJS.ProcessEnv,
  readSourceRepoRoot: () => Promise<string>,
  baseRef: string | undefined,
): Promise<string | undefined> {
  const parent = baseRef ? await existingParent(env) : undefined;
  if (!parent || !baseRef) {
    return undefined;
  }
  const sourceRoot = await readSourceRepoRoot();
  const root = backingRoot(parent, sourceRoot);
  if (!(await worktreePathExists(root))) {
    return undefined;
  }
  if (/^[0-9a-f]{7,64}$/iu.test(baseRef)) {
    // Reading objects runs none of the source's configured programs.
    const commit = ["cat-file", "-e", `${baseRef}^{commit}`];
    return (await runGit(root, commit)).code === 0 && (await runGit(sourceRoot, commit)).code !== 0
      ? root
      : undefined;
  }
  // `openclaw/first~1` resolves where `openclaw/first` lives.
  const branch = `refs/heads/${baseRef.replace(/^refs\/heads\//u, "").split(/[~^@:]/u)[0]}`;
  return (await runGit(root, ["show-ref", "--verify", "--quiet", branch])).code === 0
    ? root
    : undefined;
}

async function isPartialClone(source: ResolvedRepository): Promise<boolean> {
  const result = await runGit(source.repoRoot, [
    "config",
    "--get-regexp",
    "^(extensions\\.partialclone|remote\\..*\\.promisor)$",
  ]);
  return (
    result.code === 0 &&
    result.stdout.split("\n").some((line) => line && !/ false$/iu.test(line.trim()))
  );
}

/**
 * New session worktrees from a repository a local sandbox can write live in a Gateway-owned
 * repository, so host Git never checks out, snapshots or cleans up inside sandbox-writable
 * metadata. Partial clones keep the in-source path: their missing objects come from the remote.
 */
export async function selectSessionWorktreeRepository(params: {
  env: NodeJS.ProcessEnv;
  config: OpenClawConfig;
  source: ResolvedRepository;
  ownerKind?: string;
  baseRef?: string;
  commitGuard?: () => void;
}): Promise<ResolvedRepository> {
  const { env, source } = params;
  if (params.ownerKind !== "session") {
    return source;
  }
  if (
    ((await isSandboxWritableWorktreeSource(
      { repoRoot: source.repoRoot, commonDir: source.commonDir },
      params.config,
      env,
    )) !== "writable" ||
      (await isPartialClone(source))) &&
    // A base on a session branch stays usable after the sandbox policy changes.
    !(await resolveSessionBranchRepository(env, async () => source.repoRoot, params.baseRef))
  ) {
    return source;
  }
  await fs.mkdir(sourcesParent(env), { recursive: true, mode: 0o700 });
  const parent = await fs.realpath(sourcesParent(env));
  const root = backingRoot(parent, source.repoRoot);
  params.commitGuard?.();
  if (!(await worktreePathExists(root))) {
    await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
    const temporary = await fs.mkdtemp(path.join(parent, ".init-"));
    try {
      const objectFormat = (
        await requireGit(source.repoRoot, ["rev-parse", "--show-object-format"])
      ).trim();
      await requireGit(temporary, [
        "init",
        "--quiet",
        "--bare",
        "--template=",
        `--object-format=${objectFormat}`,
      ]);
      await requireGit(temporary, ["config", LOCAL_WORKTREE_SOURCE_CONFIG_KEY, source.repoRoot]);
      await fs.rename(temporary, root).catch(async (error: unknown) => {
        // A concurrent create won the rename; use its repository.
        if (!(await worktreePathExists(root))) {
          throw error;
        }
      });
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  }
  const now = new Date();
  await fs.utimes(root, now, now);
  // Publication follows the source's current origin, including its removal. Tracking refs stay:
  // existing worktrees may name them as their base.
  const current = (await runGit(root, ["config", "--get", "remote.origin.url"])).stdout.trim();
  if (current !== (source.originUrl ?? "")) {
    if (source.originUrl) {
      await requireGit(root, ["config", "remote.origin.url", source.originUrl]);
      await requireGit(root, [
        "config",
        "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/origin/*",
      ]);
    } else {
      await requireGit(root, ["config", "--remove-section", "remote.origin"]);
    }
  }
  params.commitGuard?.();
  return {
    ...(await resolveRegisteredRepository(root)),
    sourceRoot: source.sourceRoot,
    source,
  };
}

/**
 * Copies the exact committed base into the backing repository. Git reads the source's objects
 * and refs only; no source-configured program runs. Accepted edge: alternates, a symlinked
 * object directory or a `.git` file make Git read objects from their target, the same reach an
 * in-source checkout has. Uncommitted edits never transfer.
 */
export async function importSessionWorktreeBase(
  repository: ResolvedRepository & { source: ResolvedRepository },
  base: { commit: string; gitOperand: string; recordRef: string },
  guard: { signal?: AbortSignal; commitGuard?: () => void },
): Promise<string> {
  // Only a name of an existing remote-tracking ref keeps its tracking destination; revision
  // expressions such as `origin/main~1` are fetched by their resolved commit.
  const branchOf = async (ref: string) => {
    const branch = /^(?:refs\/remotes\/)?origin\/([^\s~^:?*[\\@{}]+)$/u.exec(ref)?.[1];
    return branch &&
      (
        await runGit(repository.source.repoRoot, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/remotes/origin/${branch}`,
        ])
      ).code === 0
      ? branch
      : undefined;
  };
  const operandBranch = await branchOf(base.gitOperand);
  const remoteBranch = operandBranch ?? (await branchOf(base.recordRef));
  if (
    !remoteBranch &&
    (await runGit(repository.repoRoot, ["cat-file", "-e", `${base.commit}^{commit}`])).code === 0
  ) {
    // A base from another session's branch is already here.
    return base.commit;
  }
  await requireGit(
    repository.repoRoot,
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-auto-maintenance",
      "--update-shallow",
      `--upload-pack=${UPLOAD_PACK}`,
      repository.source.commonDir,
      // Other bases keep a ref so later bundles for the user's repository can leave them out.
      `+${base.commit}:${remoteBranch ? `refs/remotes/origin/${remoteBranch}` : `${LOCAL_WORKTREE_IMPORT_REF_PREFIX}${base.commit}`}`,
    ],
    {
      signal: guard.signal,
      beforeRun: guard.commitGuard,
      env: appendGitConfig({ ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" }, [
        ["protocol.allow", "never"],
        ["protocol.file.allow", "always"],
      ]),
    },
  );
  // A remote-tracking operand keeps Git's upstream setup; other names do not exist here.
  return operandBranch ? base.gitOperand : base.commit;
}

// Session branch copies in the user's repository, each with the commit OpenClaw last published
// there. Kept in the backing repository's own config while the copy stays.
const BRANCH_COPY_SECTION = "openclaw-branch-copy";

export const branchCopyKey = (branch: string) => `${BRANCH_COPY_SECTION}.${branch}.commit`;

export async function readBranchCopies(root: string): Promise<Map<string, string>> {
  const listed = await runGit(root, ["config", "--get-regexp", `^${BRANCH_COPY_SECTION}\\.`]);
  // Exit 1 is no copies; anything else leaves protection unknown, so callers stop.
  if (listed.code !== 0 && listed.code !== 1) {
    throw commandError("git config --get-regexp", listed);
  }
  return new Map(
    listed.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [key = "", commit = ""] = line.split(" ");
        return [key.slice(BRANCH_COPY_SECTION.length + 1, -".commit".length), commit];
      }),
  );
}

/**
 * Removes backing repositories after their last worktree record and retained snapshot are gone,
 * and the user's repository no longer has a branch copy from them.
 */
export async function collectUnusedLocalWorktreeSources(params: {
  env: NodeJS.ProcessEnv;
  now: number;
  signal?: AbortSignal;
  commitGuard: () => void;
}): Promise<void> {
  const parent = await existingParent(params.env);
  if (!parent) {
    return;
  }
  const [records, pending] = await Promise.all([
    readRegistryWorktrees(params.env, {}),
    readPendingWorktrees(params.env),
  ]);
  const used = new Set([
    ...records.map((record) => record.repoRoot),
    ...pending.map(({ record }) => record.repoRoot),
  ]);
  for (const hash of await fs.readdir(parent)) {
    if (!HASH_DIRECTORY.test(hash)) {
      continue;
    }
    const hashDirectory = path.join(parent, hash);
    for (const name of await fs.readdir(hashDirectory).catch(() => [])) {
      const root = path.join(hashDirectory, name);
      if (used.has(root)) {
        continue;
      }
      params.signal?.throwIfAborted();
      const stat = await fs.lstat(root);
      if (!stat.isDirectory() || params.now - stat.mtimeMs < UNUSED_GRACE_MS) {
        continue;
      }
      await requireGit(root, ["worktree", "prune"], { signal: params.signal });
      if (
        (await listGitWorktrees(root, { signal: params.signal })).length > 1 ||
        (await keepsBranchCopies(root))
      ) {
        continue;
      }
      // Only session branches, which retirement already settled, may go with the repository. A
      // branch the user made in a session checkout, or a recovery ref, keeps it.
      const kept = (
        await requireGit(
          root,
          ["for-each-ref", "--format=%(refname)", "refs/heads/", "refs/openclaw/"],
          {
            signal: params.signal,
          },
        )
      )
        .split("\n")
        .find((ref) => ref && !ref.startsWith("refs/heads/openclaw/"));
      if (kept) {
        log.info(`kept Gateway-owned repository ${root}: it still has ${kept}`);
        continue;
      }
      params.commitGuard();
      await fs.rm(root, { recursive: true });
    }
    await fs.rmdir(hashDirectory).catch(() => undefined);
  }
}
