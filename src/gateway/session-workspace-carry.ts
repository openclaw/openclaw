import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SandboxContext } from "../agents/sandbox/types.js";
import { withWorktreeGitConfig } from "../agents/worktrees/checkout-git-config.js";
import { requireGit, runGit } from "../agents/worktrees/git.js";
import type { WorktreeMutationGuard } from "../agents/worktrees/types.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";

export type CarrySource =
  | { kind: "sandbox"; sandbox: SandboxContext }
  | { kind: "host"; workspaceDir: string };

// An explicit carry validation refusal before transferring any work.
export class CarryWorkRefusedError extends Error {
  constructor(
    message: string,
    readonly reason: "carry-checkout" | "carry-destination" = "carry-checkout",
  ) {
    super(message);
  }
}

type ImportedWork = {
  refName: string;
  commit: string;
  work: string;
  unsavedFiles: number;
};

const COMMIT_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const TRANSFER_REF = "refs/openclaw/carry";
const BOUNDARY_ARGS = ["rev-list", "--boundary", "--ignore-missing", "--stdin"];
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;
const TRANSFER_IDENTITY = {
  GIT_AUTHOR_NAME: "OpenClaw",
  GIT_AUTHOR_EMAIL: "openclaw@localhost",
  GIT_COMMITTER_NAME: "OpenClaw",
  GIT_COMMITTER_EMAIL: "openclaw@localhost",
};

const SANDBOX_BUNDLE = String.raw`set -eu
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
cd "$1" 2>/dev/null || exit 75
test "$(git rev-parse --show-toplevel 2>/dev/null)" = "$(pwd -P)" || exit 75
head=$(git rev-parse --verify -q 'HEAD^{commit}') || exit 75
boundary=$(git ${BOUNDARY_ARGS.join(" ")} "$head")
if [ -z "$boundary" ]; then
  exclusions="^$head"
else
  exclusions=$(printf '%s\n' "$boundary" | sed -n 's/^-/^/p')
fi
test -n "$exclusions" || exit 76
dir=$(mktemp -d)
trap 'git update-ref -d ${TRANSFER_REF} 2>/dev/null || true; rm -rf "$dir"' EXIT
export GIT_INDEX_FILE="$dir/index"
git read-tree "$head"
git add -A
tree=$(git write-tree)
work=$(GIT_AUTHOR_NAME=OpenClaw GIT_AUTHOR_EMAIL=openclaw@localhost \
  GIT_COMMITTER_NAME=OpenClaw GIT_COMMITTER_EMAIL=openclaw@localhost \
  git commit-tree --no-gpg-sign -p "$head" -m "Unsaved work" "$tree")
git update-ref ${TRANSFER_REF} "$work"
printf '%s\n' "$exclusions" | git bundle create - ${TRANSFER_REF} --stdin
`;

const notCheckout = (checkout: string) =>
  new CarryWorkRefusedError(
    `${checkout} is not a Git checkout with a commit in this conversation's workspace; nothing was moved.`,
  );
const unrelated = (checkout: string) =>
  `${checkout} shares no history with this project; nothing was moved.`;

function checkoutRelativePath(checkout: string): string {
  const normalized = path.posix.normalize(checkout.replaceAll("\\", "/")).replace(/\/+$/u, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized.includes("\0") ||
    path.posix.isAbsolute(normalized) ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new CarryWorkRefusedError(
      `Checkout ${JSON.stringify(checkout)} must be a folder inside this conversation's workspace; nothing was moved.`,
    );
  }
  return normalized;
}

async function bundleInSandbox(
  sandbox: SandboxContext,
  checkout: string,
  revisions: string,
  bundlePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const bundle = await sandbox.backend!.runShellCommand({
    script: SANDBOX_BUNDLE,
    args: [path.posix.join(sandbox.containerWorkdir, checkout)],
    stdin: revisions,
    allowFailure: true,
    signal,
  });
  if (bundle.code === 75) {
    throw notCheckout(checkout);
  }
  if (bundle.code === 76) {
    return false;
  }
  if (bundle.code !== 0 || bundle.stdout.length === 0) {
    throw new Error(`The work in ${checkout} could not be read; nothing was moved.`);
  }
  await fs.writeFile(bundlePath, bundle.stdout);
  return true;
}

async function ownsGitData(directory: string, root: string, guard: { signal?: AbortSignal }) {
  const [gitDir, commonDir] = await Promise.all([
    requireGit(directory, ["rev-parse", "--absolute-git-dir"], guard),
    requireGit(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"], guard),
  ]);
  for (const dir of new Set([gitDir, commonDir])) {
    const real = await fs.realpath(dir);
    const relative = path.relative(root, real);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return false;
    }
    const entries = await listDirectoryTreeStrict(real).catch(() => undefined);
    if (!entries || entries.some(({ dirent }) => dirent.isSymbolicLink())) {
      return false;
    }
  }
  const alternates = await fs
    .stat(path.join(commonDir, "objects", "info", "alternates"))
    .catch(() => undefined);
  return !alternates;
}

async function bundleOnHost(
  workspaceDir: string,
  checkout: string,
  revisions: string,
  bundlePath: string,
  guard: { signal?: AbortSignal; beforeRun: () => void },
): Promise<boolean> {
  const [root, directory] = await Promise.all([
    fs.realpath(workspaceDir),
    fs.realpath(path.join(workspaceDir, checkout)).catch(() => undefined),
  ]);
  const relative = directory && path.relative(root, directory);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw notCheckout(checkout);
  }
  const topLevel = await runGit(directory, ["rev-parse", "--show-toplevel"], guard);
  if (topLevel.code !== 0 || (await fs.realpath(topLevel.stdout.trim())) !== directory) {
    throw notCheckout(checkout);
  }
  if (!(await ownsGitData(directory, root, guard))) {
    throw new CarryWorkRefusedError(
      `${checkout} keeps Git data outside this conversation's workspace, or too large or unreadable to check; nothing was moved.`,
    );
  }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-carry-index-"));
  try {
    return await withWorktreeGitConfig(directory, true, guard, async (git) => {
      const resolved = await git.run(directory, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
      if (resolved.code !== 0) {
        throw notCheckout(checkout);
      }
      const head = resolved.stdout.trim();
      const boundary = await git.require(directory, [...BOUNDARY_ARGS, head], {
        input: revisions,
        maxOutputBytes: MAX_HISTORY_BYTES,
        terminateOnOutputLimit: true,
      });
      const exclusions = boundary
        ? boundary
            .split(/\r?\n/u)
            .flatMap((line) => (line.startsWith("-") ? [`^${line.slice(1)}`] : []))
        : [`^${head}`];
      if (exclusions.length === 0) {
        return false;
      }
      const env = { ...TRANSFER_IDENTITY, GIT_INDEX_FILE: path.join(temporary, "index") };
      await git.require(directory, ["read-tree", head], { env });
      await git.require(directory, ["add", "-A"], { env });
      const tree = await git.require(directory, ["write-tree"], { env });
      const work = await git.require(
        directory,
        ["commit-tree", "-p", head, "-m", "Unsaved work", tree],
        { env },
      );
      await git.require(directory, ["update-ref", TRANSFER_REF, work]);
      try {
        await git.require(directory, ["bundle", "create", bundlePath, TRANSFER_REF, "--stdin"], {
          input: `${exclusions.join("\n")}\n`,
        });
      } finally {
        await git.run(directory, ["update-ref", "-d", TRANSFER_REF]);
      }
      return true;
    });
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

export async function importCarriedWork(params: {
  source: CarrySource;
  checkout: string;
  projectRoot: string;
  refName: string;
  signal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<ImportedWork> {
  const { projectRoot, refName, signal, source } = params;
  const checkout = checkoutRelativePath(params.checkout);
  const guard = { signal, beforeRun: params.assertCurrent };
  const branchTips = await requireGit(
    projectRoot,
    ["for-each-ref", "--count=200", "--format=%(objectname)", "refs/heads", "refs/remotes"],
    guard,
  );
  // Registration also accepts a detached committed HEAD. Carry requires branch history.
  if (!branchTips) {
    throw new CarryWorkRefusedError(unrelated(checkout), "carry-destination");
  }
  const bases = branchTips.split(/\r?\n/u).filter((base) => COMMIT_PATTERN.test(base));
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-carry-"));
  try {
    const bundlePath = path.join(temporary, "work.bundle");
    const bundle = (commits: string) => {
      const revisions = `^${commits.replace(/\r?\n/gu, "\n^")}\n`;
      return source.kind === "sandbox"
        ? bundleInSandbox(source.sandbox, checkout, revisions, bundlePath, signal)
        : bundleOnHost(source.workspaceDir, checkout, revisions, bundlePath, guard);
    };
    if (bases.length === 0) {
      throw new Error(unrelated(checkout));
    }
    if (!(await bundle(bases.join("\n")))) {
      const history = await requireGit(projectRoot, ["rev-list", ...bases], {
        ...guard,
        env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
        maxOutputBytes: MAX_HISTORY_BYTES,
        terminateOnOutputLimit: true,
      });
      if (!(await bundle(history))) {
        throw new CarryWorkRefusedError(unrelated(checkout));
      }
    }
    params.assertCurrent();
    await requireGit(
      projectRoot,
      ["fetch", "--no-tags", "--no-write-fetch-head", bundlePath, `${TRANSFER_REF}:${refName}`],
      guard,
    );
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
  const [work, commit, extra] = (
    await requireGit(projectRoot, ["rev-list", "--parents", "-n", "1", refName], guard)
  ).split(" ");
  if (!work || !commit || extra !== undefined) {
    await deleteCarryRef(projectRoot, refName);
    throw new Error(`The work in ${checkout} could not be read; nothing was moved.`);
  }
  const changed = await requireGit(
    projectRoot,
    ["diff", "--no-renames", "--name-only", "-z", commit, work],
    guard,
  );
  return { refName, work, commit, unsavedFiles: changed.split("\0").filter(Boolean).length };
}

export async function deleteCarryRef(projectRoot: string, refName: string): Promise<void> {
  await runGit(projectRoot, ["update-ref", "-d", refName]);
}

export async function applyUnsavedWork(
  work: string,
  worktreePath: string,
  guard: WorktreeMutationGuard,
) {
  await withWorktreeGitConfig(
    worktreePath,
    true,
    { signal: guard.signal, beforeRun: guard.commitGuard },
    (git) => git.require(worktreePath, ["restore", `--source=${work}`, "--worktree", "--", "."]),
  );
}

const PREVIEW_STATUS_ARGS = [
  "--no-optional-locks",
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
  "--no-renames",
];

const SANDBOX_LIST = String.raw`set -u
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
git() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
cd "$1" || exit 0
status=$(mktemp) || exit 1
trap 'rm -f "$status"' EXIT
for marker in */.git */*/.git; do
  dir=$(dirname "$marker")
  test "$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" = "$(cd "$dir" && pwd -P)" || continue
  commit=$(git -C "$dir" rev-parse --verify -q 'HEAD^{commit}') || continue
  git -C "$dir" ${PREVIEW_STATUS_ARGS.join(" ")} > "$status" || continue
  origin=$(git -C "$dir" config --get remote.origin.url || true)
  count=$(tr -cd '\000' < "$status" | wc -c)
  printf '%s\0%s\0%s\0%s\0' "$dir" "$origin" "$commit" "$count"
done
`;

type CarryCheckout = { path: string; originUrl: string; commit: string; unsavedFiles: number };

const MAX_LISTED_CHECKOUTS = 32;

async function listOnHost(workspaceDir: string, signal?: AbortSignal): Promise<CarryCheckout[]> {
  const root = await fs.realpath(workspaceDir);
  const folders = async (relative: string) =>
    (await fs.readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []))
      .filter((child) => child.isDirectory() && !child.name.startsWith("."))
      .map((child) => path.join(relative, child.name));
  const candidates: string[] = [];
  for (const first of await folders("")) {
    candidates.push(first, ...(await folders(first)));
  }
  const checkouts: CarryCheckout[] = [];
  for (const relative of candidates) {
    if (checkouts.length >= MAX_LISTED_CHECKOUTS) {
      break;
    }
    const directory = path.join(root, relative);
    const marker = await fs.lstat(path.join(directory, ".git")).catch(() => undefined);
    const topLevel =
      marker && (await runGit(directory, ["rev-parse", "--show-toplevel"], { signal }));
    if (
      !topLevel ||
      topLevel.code !== 0 ||
      topLevel.stdout.trim() !== directory ||
      !(await ownsGitData(directory, root, { signal }))
    ) {
      continue;
    }
    const gitDir = await requireGit(directory, ["rev-parse", "--absolute-git-dir"], { signal });
    const origin = await runGit(
      directory,
      ["config", "--file", path.join(gitDir, "config"), "--get", "remote.origin.url"],
      { signal },
    );
    const head = await runGit(directory, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {
      signal,
    });
    if (head.code === 0 && COMMIT_PATTERN.test(head.stdout.trim())) {
      const status = await withWorktreeGitConfig(directory, true, { signal }, (git) =>
        git.run(directory, PREVIEW_STATUS_ARGS),
      );
      if (status.code !== 0) {
        continue;
      }
      checkouts.push({
        path: relative.split(path.sep).join("/"),
        originUrl: origin.code === 0 ? origin.stdout.trim() : "",
        commit: head.stdout.trim(),
        unsavedFiles: status.stdout.split("\0").filter(Boolean).length,
      });
    }
  }
  return checkouts;
}

export async function listCarryCheckouts(
  source: CarrySource,
  signal?: AbortSignal,
): Promise<CarryCheckout[]> {
  if (source.kind === "host") {
    return await listOnHost(source.workspaceDir, signal);
  }
  const listed = await source.sandbox.backend!.runShellCommand({
    script: SANDBOX_LIST,
    args: [source.sandbox.containerWorkdir],
    allowFailure: true,
    signal,
  });
  const fields = listed.code === 0 ? listed.stdout.toString().split("\0") : [];
  const checkouts: CarryCheckout[] = [];
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const checkoutPath = fields[index]!;
    const originUrl = fields[index + 1]!;
    const commit = fields[index + 2]!;
    const unsavedFiles = Number(fields[index + 3]);
    if (COMMIT_PATTERN.test(commit) && Number.isSafeInteger(unsavedFiles) && unsavedFiles >= 0) {
      checkouts.push({ path: checkoutPath, originUrl, commit, unsavedFiles });
    }
  }
  return checkouts.slice(0, MAX_LISTED_CHECKOUTS);
}
