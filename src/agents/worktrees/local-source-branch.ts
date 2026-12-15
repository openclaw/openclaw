import { createHash } from "node:crypto";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { shellEscape } from "../../shared/shell-quote.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { resolveAgentWritableGitDir } from "./checkout-policy.js";
import { requireGit, requireGitBuffer, runGit } from "./git.js";
import {
  branchCopyKey,
  isWorktreeRepositoryForSource,
  LOCAL_WORKTREE_IMPORT_REF_PREFIX,
  LOCAL_WORKTREE_SOURCE_CONFIG_KEY,
  readLocalWorktreeSourceMatcher,
} from "./local-source.js";
import { readRegistryWorktree } from "./registry-read.js";
import type { ManagedWorktreeRecord } from "./types.js";

const log = createSubsystemLogger("worktrees");

// Both scripts run in a one-shot container with only the user's Git directory mounted, so that
// repository's config and hooks never run on the host. A branch checked out in any of the
// user's worktrees is never moved or deleted: its files would no longer match it. Git reads
// the checked-out branches itself, since reftable repositories keep only placeholder HEAD files.
// A copy is OpenClaw's only while it still names the commit OpenClaw last published ($3 or $2);
// a symbolic ref or any other value is the user's.
const CHECKED_OUT = `checked_out() {
  if git worktree list --porcelain | grep -qxF "branch $1"; then return 0; fi
  # A rebase or bisect detaches HEAD but still occupies its branch.
  for name in rebase-merge/head-name rebase-apply/head-name BISECT_START worktrees/*/rebase-merge/head-name worktrees/*/rebase-apply/head-name worktrees/*/BISECT_START; do
    if [ -f "$name" ] && { [ "$(cat "$name")" = "$1" ] || [ "refs/heads/$(cat "$name")" = "$1" ]; }; then return 0; fi
  done
  return 1
}
export GIT_DIR="$PWD"
ref="refs/heads/$1"
if git symbolic-ref -q "$ref" >/dev/null; then echo "it is a symbolic ref" >&2; exit 4; fi
old=$(git rev-parse -q --verify "$ref" || true)`;
// A bundle fetch only fast-forwards, and an existing commit moves only to a descendant.
const PUBLISH_BRANCH = `set -e
${CHECKED_OUT}
if checked_out "$ref"; then echo "it is checked out" >&2; exit 3; fi
if [ "$old" = "$2" ]; then exit 0; fi
if [ -n "$old" ] && [ "$old" != "$3" ]; then echo "it changed since OpenClaw last published it" >&2; exit 4; fi
if git cat-file -e "$2^{commit}" 2>/dev/null; then
  if [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "$2"; then echo "it has commits the session lacks" >&2; exit 4; fi
  git update-ref --no-deref "$ref" "$2" "$old"
  exit 0
fi
bundle=$(mktemp)
trap 'rm -f "$bundle"' EXIT
cat >"$bundle"
# Git's own message names the cause: a rejected non-fast-forward or a held lock.
git fetch --quiet --no-tags --no-write-fetch-head "$bundle" "$ref:$ref"`;
// Deletes the copy only while it still names the commit OpenClaw last published.
const RETIRE_BRANCH = `set -e
${CHECKED_OUT}
[ -n "$old" ] || exit 0
if checked_out "$ref" || [ "$old" != "$2" ]; then echo "it is checked out or has changed" >&2; exit 5; fi
git update-ref --no-deref -d "$ref" "$2"`;

// A repository hook or lock may hang; later copies for the same repository wait on this one.
const CONTAINER_RUN_TIMEOUT_MS = 2 * 60_000;

type BranchRecord = Pick<ManagedWorktreeRecord, "ownerKind" | "repoRoot" | "branch">;

// One container per user repository; its runs take turns.
const queues = new Map<string, Promise<unknown>>();

async function readPublished(record: BranchRecord): Promise<string | undefined> {
  return (
    (
      await runGit(record.repoRoot, ["config", "--get", branchCopyKey(record.branch)])
    ).stdout.trim() || undefined
  );
}

function fetchCommand(record: BranchRecord, userRoot: string, into: string) {
  return `git -C ${shellEscape(userRoot)} fetch ${shellEscape(record.repoRoot)} ${shellEscape(`${record.branch}${into}`)}`;
}

/** The user's repository behind a Gateway-owned backing repository, checked against its path. */
async function readUserRoot(record: BranchRecord): Promise<string | undefined> {
  if (
    record.ownerKind !== "session" ||
    !(await readLocalWorktreeSourceMatcher(process.env))(record.repoRoot)
  ) {
    return undefined;
  }
  const root = (
    await runGit(record.repoRoot, ["config", "--get", LOCAL_WORKTREE_SOURCE_CONFIG_KEY])
  ).stdout.replace(/\n$/u, "");
  return root && (await isWorktreeRepositoryForSource(process.env, record.repoRoot, root))
    ? root
    : undefined;
}

type ContainerRun = {
  sessionKey: string;
  userRoot: string;
  script: string;
  args: string[];
  input?: Buffer;
};

/**
 * Runs `script` in a short-lived container from the agent's sandbox image and hardening, with the
 * network off, no configured binds, env or setup command, and only the user's Git directory
 * mounted. Returns false unless that agent's own sandbox can already write that directory.
 */
async function runInUserRepositoryContainer(params: ContainerRun): Promise<boolean> {
  const { userRoot } = params;
  const previous = queues.get(userRoot) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => runContainer(params));
  queues.set(userRoot, current);
  try {
    return await current;
  } finally {
    if (queues.get(userRoot) === current) {
      queues.delete(userRoot);
    }
  }
}

async function runContainer(params: ContainerRun): Promise<boolean> {
  // Queued runs check the current sandbox policy when they start.
  const [{ getRuntimeConfig }, { resolveSessionAgentId }] = await Promise.all([
    import("../../config/config.js"),
    import("../agent-scope.js"),
  ]);
  const cfg = getRuntimeConfig();
  const agentId = resolveSessionAgentId({ config: cfg, sessionKey: params.sessionKey });
  const gitDir = await resolveAgentWritableGitDir(params.userRoot, cfg, process.env, agentId);
  if (!gitDir) {
    return false;
  }
  const [
    { resolveSandboxConfigForAgent },
    { DOCKER_SANDBOX_ENGINE, execContainer, ensureSandboxContainer },
    { bindPodmanSandboxEngine, resolvePodmanSandboxRuntimeInfo },
    { resolveSandboxDockerUser },
    { acquireSandboxRuntimeUse, withSandboxRegistrySettlement },
    { scheduleSandboxPrune },
    { captureOpenClawStateWorkerContext },
  ] = await Promise.all([
    import("../sandbox/config.js"),
    import("../sandbox/docker.js"),
    import("../sandbox/podman-runtime.js"),
    import("../sandbox/docker-user.js"),
    import("../sandbox/registry-lifecycle.js"),
    import("../sandbox/prune.js"),
    import("../../state/openclaw-state-worker-context.js"),
  ]);
  const sandbox = resolveSandboxConfigForAgent(cfg, agentId);
  const podmanTarget =
    sandbox.backend === "podman" ? (await resolvePodmanSandboxRuntimeInfo()).target : undefined;
  const engine = podmanTarget ? bindPodmanSandboxEngine(podmanTarget) : DOCKER_SANDBOX_ENGINE;
  const { agentBindSource: _agentBindSource, ...configured } = sandbox.docker;
  const docker = await resolveSandboxDockerUser({
    backend: sandbox.backend,
    workspaceDir: gitDir,
    docker: { ...configured, network: "none", env: {}, binds: undefined, setupCommand: undefined },
  });
  // Agent-shaped so sandbox retirement resolves the agent's backend for this runtime.
  const scopeKey = `agent:${agentId}:worktree-branch-copy:${createHash("sha256").update(gitDir).digest("hex").slice(0, 24)}`;
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => context.admission.assertCurrent();
  // As with dependency template builders: stop the container after each run and leave its
  // registry entry for reuse; sandbox pruning removes it once idle.
  return await withSandboxRegistrySettlement(context, async () => {
    const use = await acquireSandboxRuntimeUse({ scopeKey, workspaceDir: gitDir }, context);
    let containerId: string | undefined;
    try {
      const started = await ensureSandboxContainer({
        engine,
        podmanTarget,
        scopeKey,
        workspaceDir: gitDir,
        agentWorkspaceDir: gitDir,
        cfg: { ...sandbox, scope: "session", workspaceAccess: "rw", docker },
        assertCurrent,
      });
      containerId = started.containerId;
      const result = await execContainer(
        engine,
        [
          "exec",
          "-i",
          "--workdir",
          docker.workdir,
          started.containerId,
          "/bin/sh",
          "-c",
          params.script,
          "sh",
          ...params.args,
        ],
        {
          allowFailure: true,
          input: params.input ?? Buffer.alloc(0),
          assertCurrent,
          signal: AbortSignal.timeout(CONTAINER_RUN_TIMEOUT_MS),
        },
      );
      if (result.code !== 0) {
        // One log line: Git's own message, its lines joined.
        throw new Error(result.stderr.trim().replace(/\s*\n\s*/gu, "; ") || `exit ${result.code}`);
      }
      return true;
    } finally {
      try {
        if (containerId) {
          await execContainer(engine, ["kill", containerId], { allowFailure: true });
        }
      } finally {
        use[Symbol.dispose]();
        scheduleSandboxPrune(assertCurrent, true);
      }
    }
  });
}

/**
 * After a run on a session worktree in a Gateway-owned backing repository, makes its branch
 * visible in the user's repository. Never fails the run: when it cannot, it logs a fetch command.
 */
export async function publishSessionWorktreeBranchCopy(
  id: string,
  context: OpenClawStateWorkerContext,
): Promise<void> {
  const record = await readRegistryWorktree(context, id);
  if (
    !record?.ownerId ||
    record.ownerKind !== "session" ||
    !(await readLocalWorktreeSourceMatcher(context.environment))(record.repoRoot)
  ) {
    return;
  }
  const userRoot = await readUserRoot(record).catch(() => undefined);
  if (!userRoot) {
    return;
  }
  const ref = `refs/heads/${record.branch}`;
  try {
    const commit = (
      await runGit(record.repoRoot, ["rev-parse", "--verify", "-q", ref])
    ).stdout.trim();
    const published = await readPublished(record);
    if (!commit || published === commit) {
      return;
    }
    // Only the session's own commits travel: the user's repository has the imported bases and
    // everything published before. With nothing left, Git refuses an empty bundle and the
    // container finds the commit locally.
    const bundle = await requireGitBuffer(record.repoRoot, [
      "bundle",
      "create",
      "-",
      ref,
      "--not",
      "--remotes",
      `--glob=${LOCAL_WORKTREE_IMPORT_REF_PREFIX}*`,
      ...(published ? [published] : []),
    ]).catch(() => Buffer.alloc(0));
    const ran = await runInUserRepositoryContainer({
      sessionKey: record.ownerId,
      userRoot,
      script: PUBLISH_BRANCH,
      args: [record.branch, commit, published ?? ""],
      input: bundle,
    });
    if (!ran) {
      log.warn(
        `session branch ${record.branch} is kept in ${record.repoRoot}; this agent's sandbox cannot update ${userRoot}. Bring it over with: ${fetchCommand(record, userRoot, `:${record.branch}`)}`,
      );
      return;
    }
    await requireGit(record.repoRoot, ["config", branchCopyKey(record.branch), commit]);
  } catch (error) {
    log.warn(
      `session branch ${record.branch} was not updated in ${userRoot}: ${formatErrorMessage(error)}. Your branch is unchanged; to compare, run ${fetchCommand(record, userRoot, "")} and inspect FETCH_HEAD`,
    );
  }
}

/**
 * At final retirement, removes the visible copy of a session branch once its backing branch is
 * gone, only while the copy still names the last published commit and is not checked out.
 * Never fails retirement: without a container the copy stays and is logged.
 */
export async function retireSessionWorktreeBranchCopy(
  record: BranchRecord & Pick<ManagedWorktreeRecord, "ownerId">,
): Promise<void> {
  const sessionKey = record.ownerId;
  const userRoot = sessionKey ? await readUserRoot(record).catch(() => undefined) : undefined;
  if (!sessionKey || !userRoot) {
    return;
  }
  try {
    const published = await readPublished(record);
    const ref = `refs/heads/${record.branch}`;
    if (
      !published ||
      (await runGit(record.repoRoot, ["show-ref", "--verify", "--quiet", ref])).code === 0
    ) {
      return;
    }
    const removed = await runInUserRepositoryContainer({
      sessionKey,
      userRoot,
      script: RETIRE_BRANCH,
      args: [record.branch, published],
    });
    // A kept copy keeps its record, so orphan cleanup in the user's repository leaves it alone.
    if (removed) {
      await runGit(record.repoRoot, ["config", "--unset", branchCopyKey(record.branch)]);
    } else {
      log.info(
        `kept retired session branch copy ${record.branch} in ${userRoot}; this agent's sandbox cannot update it`,
      );
    }
  } catch (error) {
    log.info(
      `kept retired session branch copy ${record.branch} in ${userRoot}: ${formatErrorMessage(error)}`,
    );
  }
}
