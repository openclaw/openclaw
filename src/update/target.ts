import path from "node:path";
import { validRange } from "semver";
import { readArchiveEntry } from "../infra/archive.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { gitCommandArgv, gitReadOnlyEnvironment } from "../infra/git-exec.js";
import {
  retryableGitNetworkOperation,
  UPDATE_GIT_RETRY_DELAYS_MS,
  withGitNetworkRetry,
} from "../infra/git-network-retry.js";
import { packNpmSpecToArchive, withInstallWorkspace } from "../infra/install-source-utils.js";
import { isExactRegistryVersion } from "../infra/npm-registry-spec.js";
import { normalizePackageTagInput } from "../infra/package-tag.js";
import { parseOpenClawReleaseVersion } from "../infra/semver.js";
import { DEV_BRANCH, getGitTargetChannel, type UpdateChannel } from "../infra/update-channels.js";
import { fetchNpmTagVersion, resolveNpmChannelTag } from "../infra/update-check.js";
import { isFullGitObjectId } from "../infra/update-dev-target.js";
import { assertCompleteGitCommand } from "../infra/update-git-metadata.js";
import {
  canResolveRegistryVersionForPackageTarget,
  resolveGlobalInstallSpec,
} from "../infra/update-global.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { isFailedUpdateStep } from "../infra/update-run-step.js";
import { runStep } from "../infra/update-runner-command.js";
import {
  resolveGitNoLazyFetchArgs,
  type StepFactory,
} from "../infra/update-runner-git-commands.js";
import {
  DEV_UPDATE_CANDIDATE_LIMIT,
  hasSameReplayConflictObjects,
  LOCAL_REPLAY_CONFLICT_REASON,
  replayLocalCommits,
} from "../infra/update-runner-git-replay.js";
import {
  assertGitRemoteTargetSnapshot,
  fetchGitUpdateTarget,
  readGitRemoteChannelTarget,
  readGitTagSnapshot,
  withGitTargetInspectionRoot,
  type GitTagUpdate,
} from "../infra/update-runner-git-target.js";
import {
  prepareGitCandidateTransfer,
  releaseGitCandidateTransferKeep,
  type GitCandidateTransferKeep,
} from "../infra/update-runner-git-transfer.js";
import type { CommandRunner, RunStepOptions } from "../infra/update-runner-types.js";
import type { UpdateStepResult } from "../infra/update-step-result.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { runCommandWithTimeout } from "../process/exec.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";

export type UpdateTarget =
  | {
      kind: "git";
      checkout: string;
      sha: string;
      version: string;
      replayedRoot?: string;
      tagRefresh?: { updates: readonly GitTagUpdate[]; keep: GitCandidateTransferKeep };
    }
  | {
      kind: "package";
      spec: string;
      version: string;
      engines?: { node?: string };
      schemaVersions?: OpenClawSchemaVersions;
      archivePath?: string;
    };

export function resolveGitReleaseTag({
  tag,
  sha,
}: {
  tag?: string;
  sha?: string;
}): string | undefined {
  if (tag === undefined) {
    return undefined;
  }
  const input = tag.trim();
  const version = parseOpenClawReleaseVersion(input.replace(/^v/iu, ""));
  if (!version) {
    const alias = normalizePackageTagInput(input, ["openclaw"]) ?? input;
    const revision =
      /^[a-f\d]{4,64}$/iu.test(alias) ||
      /~\d*(?:[~^:]|$)|\.\.|^(?:HEAD|[A-Z_]+_HEAD|AUTO_MERGE)$/u.test(alias);
    const versionLike = /^(?:v[v._\s-]*)?\d/iu.test(alias);
    const namedAlias =
      !revision && !versionLike && /^[\w.!~*'()-]+$/u.test(alias) && validRange(alias) === null;
    const packageSpec =
      !canResolveRegistryVersionForPackageTarget(input) &&
      (!input.includes("#") || /^[^#]*[:/]/u.test(input));
    if (!input.startsWith("refs/") && (namedAlias || packageSpec)) {
      return undefined;
    }
    throw new Error(
      `Invalid Git release tag ${JSON.stringify(input)}. Use an exact release version.`,
    );
  }
  if (sha) {
    throw new Error("Choose either --tag or --sha for a Git update.");
  }
  return `v${version.version}`;
}

/** Saved channels select a version; only an explicit request switches a Git install to npm. */
export function resolveTargetKind(
  installed: UpdateTarget["kind"],
  requestedChannel?: UpdateChannel,
): UpdateTarget["kind"] {
  return requestedChannel === "stable" || requestedChannel === "beta" ? "package" : installed;
}

/** CLI pins must fit the shipped build identity and keep Git selection distinct from package switches. */
export function assertGitUpdateOptions(opts: {
  sha?: string;
  channel?: UpdateChannel | null;
}): void {
  if (opts.sha === undefined) {
    return;
  }
  if (opts.sha.length === 64 && isFullGitObjectId(opts.sha)) {
    throw new Error(
      "This build supports SHA-1 commit pins only. Use a SHA-1 checkout or a package install.",
    );
  }
  if (opts.sha.length !== 40 || !isFullGitObjectId(opts.sha)) {
    throw new Error("--sha requires a full 40-character hexadecimal SHA-1 commit ID.");
  }
  if (resolveTargetKind("git", opts.channel ?? undefined) === "package") {
    throw new Error(
      "--sha cannot be combined with an explicit package channel. Omit --channel or select --channel dev for a Git commit.",
    );
  }
}

/** A replay may have the same contents as the serving build but a new commit timestamp. */
export async function gitTargetIsCurrent(
  target: Pick<Extract<UpdateTarget, { kind: "git" }>, "sha" | "checkout" | "replayedRoot">,
  loaded: string | null,
  timeoutMs: number,
): Promise<boolean> {
  if (!loaded || !/^[0-9a-f]{7,64}$/iu.test(loaded)) {
    return false;
  }
  if (gitCommitPrefixesMatch(target.sha, loaded)) {
    return true;
  }
  if (!target.replayedRoot) {
    return false;
  }
  const built = `${loaded}^{commit}`;
  const args = ["rev-parse", built, `${built}^{tree}`, `${target.sha}^{tree}`];
  const result = await runCommandWithTimeout(gitCommandArgv(target.checkout, args), {
    env: gitReadOnlyEnvironment(args),
    timeoutMs,
  });
  const [commit, builtTree, targetTree] = result.stdout.trim().split(/\r?\n/u);
  return (
    result.code === 0 &&
    commit?.startsWith(loaded.toLowerCase()) === true &&
    Boolean(builtTree) &&
    builtTree === targetTree
  );
}

export async function addGitCandidateWorktree(
  checkout: string,
  releaseRoot: string,
  sha: string,
  step: StepFactory,
) {
  // Fixture paths exceed MAX_PATH under the release root; the Git owner enables long paths.
  const argv = gitCommandArgv(checkout, ["worktree", "add", "--detach", releaseRoot, sha]);
  const result = await runStep(step("worktree", argv, checkout));
  if (isFailedUpdateStep(result)) {
    throw new Error(result.stderrTail || "Could not create the candidate Git worktree.");
  }
}

/** The check command and launcher readiness sender were introduced together. */
export async function gitTargetSupportsReleaseUpdates(
  checkout: string,
  sha: string,
  timeoutMs: number,
): Promise<boolean> {
  const marker = "src/update/check-release.ts";
  const deadline = Date.now() + timeoutMs;
  const git = (args: string[]) =>
    runCommandWithTimeout(["git", "-C", checkout, ...args], {
      timeoutMs: Math.max(1, deadline - Date.now()),
    });
  const probe = await git(["cat-file", "-e", `${sha}:${marker}`]);
  if (probe.termination === "exit") {
    if (probe.code === 0) {
      return true;
    }
    // A missing blob and an absent path both fail cat-file. Only an empty tree listing proves absence.
    const tree = await git(["ls-tree", "--name-only", sha, "--", marker]);
    if (tree.termination === "exit" && tree.code === 0 && !tree.stdout) {
      return false;
    }
    throw new Error(tree.stderr || probe.stderr || "Git could not read the release-check file.");
  }
  throw new Error(probe.stderr || `Git lookup ended: ${probe.termination}`);
}

/** Resolve once; preparation and engine checks consume the same pinned target. */
export async function resolveTarget(params: {
  kind: UpdateTarget["kind"];
  channel: UpdateChannel;
  checkout?: string;
  tag?: string;
  sha?: string;
  timeoutMs?: number;
  /** The release worktree or package archive lives here through preparation. */
  staging?: string;
  onReplaySkipped?: (message: string) => Promise<void>;
}): Promise<UpdateTarget> {
  const timeoutMs = params.timeoutMs ?? 120_000;
  if (params.kind === "package") {
    if (params.sha) {
      throw new Error("A Git SHA requires a Git install.");
    }
    const requestedTag = params.tag ?? "latest";
    let spec = resolveGlobalInstallSpec({ packageName: "openclaw", tag: requestedTag });
    if (!canResolveRegistryVersionForPackageTarget(spec) || spec !== `openclaw@${requestedTag}`) {
      // Packing uses a private workspace; local artifact paths belong to the invoking cwd.
      if (spec.startsWith("file:")) {
        spec = `file:${path.resolve(spec.slice(5))}`;
      } else if (spec.startsWith(".") || path.isAbsolute(spec)) {
        spec = path.resolve(spec);
      }
      const readTarget = async (cwd: string): Promise<UpdateTarget> => {
        const packed = await packNpmSpecToArchive({
          spec,
          cwd,
          timeoutMs,
          workTimeoutMs: timeoutMs,
        });
        if (!packed.ok) {
          throw new Error(packed.error);
        }
        const manifest: { name?: string; version?: string; engines?: { node?: string } } =
          JSON.parse(
            (
              await readArchiveEntry(packed.archivePath, "package/package.json", {
                maxBytes: 1024 * 1024,
              })
            ).toString("utf8"),
          );
        if (manifest.name !== "openclaw" || !manifest.version) {
          throw new Error("The update artifact must contain the openclaw package and a version.");
        }
        return {
          kind: "package",
          spec,
          ...(params.staging ? { archivePath: packed.archivePath } : {}),
          version: manifest.version,
          engines: manifest.engines ?? {},
          schemaVersions: parsePackageOpenClawSchemaVersions(manifest),
        };
      };
      return params.staging
        ? await readTarget(params.staging)
        : await withInstallWorkspace("openclaw-update-target-", readTarget);
    }
    const selected = params.tag
      ? await fetchNpmTagVersion({ tag: params.tag, timeoutMs })
      : await resolveNpmChannelTag({ channel: params.channel, timeoutMs });
    if (!selected.version) {
      throw new Error(selected.error ?? "No release is available for this channel.");
    }
    if (!isExactRegistryVersion(selected.version)) {
      throw new Error(
        `The package registry returned an invalid version: ${selected.version}. Try again later, or report this response to the registry operator.`,
      );
    }
    return {
      kind: "package",
      spec: `openclaw@${selected.version}`,
      version: selected.version,
      engines: selected.metadata?.nodeEngine ? { node: selected.metadata.nodeEngine } : undefined,
      schemaVersions: selected.metadata?.schemaVersions,
    };
  }
  if (!params.checkout) {
    throw new Error("Git updates require a checkout.");
  }
  if (params.channel === "extended-stable") {
    throw new Error("unsupported_git_channel");
  }
  const channel = params.channel;
  let selectedTag: string | undefined;
  const deadline = Date.now() + timeoutMs;
  const installedRoot = params.checkout;
  const runCommand: RunStepOptions["runCommand"] = (argv, options) => {
    const operation = retryableGitNetworkOperation(argv.slice(1));
    return withGitNetworkRetry(
      operation,
      {
        timeoutMs: Math.min(options.timeoutMs ?? timeoutMs, Math.max(1, deadline - Date.now())),
        retryDelaysMs: operation === "fetch" ? UPDATE_GIT_RETRY_DELAYS_MS : undefined,
        signal: resolveCommandProcessSignal(options.signal),
      },
      (attemptTimeoutMs) =>
        runCommandWithTimeout(argv, {
          ...options,
          timeoutMs: attemptTimeoutMs,
          killProcessTree: true,
        }),
    );
  };
  const resolveGit = async (
    sourceRoot: string,
    runner: CommandRunner,
  ): Promise<Extract<UpdateTarget, { kind: "git" }>> => {
    let checkout = sourceRoot;
    const git = async (args: string[], allowMissing = false) => {
      const result = await runner(gitCommandArgv(checkout, args), {});
      if (result.termination === "exit" && !result.killed && !result.signal) {
        if (result.code === 0) {
          return result.stdout.trim();
        }
        if (allowMissing && result.code === 1) {
          return "";
        }
      }
      throw new Error(`git ${args[0]} failed: ${result.stderr.slice(-8192)}`);
    };
    const steps: UpdateStepResult[] = [];
    const step = (name: string, argv: string[], cwd: string): RunStepOptions => ({
      name,
      argv,
      cwd,
      timeoutMs,
      runCommand: runner,
      stepIndex: steps.length,
      totalSteps: 1,
      results: steps,
    });
    const fetched = await fetchGitUpdateTarget({
      root: checkout,
      channel: getGitTargetChannel(params) ?? params.channel,
      releaseTag: params.tag,
      ...(params.sha ? { devTarget: { mode: "detached" as const, ref: params.sha } } : {}),
      name: "fetch",
      step,
      workStep: step,
      steps,
    });
    if (!fetched.ok) {
      throw new Error(
        steps.at(-1)?.stderrTail ||
          fetched.reason ||
          (params.tag
            ? `Could not fetch Git release tag ${params.tag}.`
            : "Git target fetch failed."),
      );
    }
    checkout = fetched.releaseRoot ?? checkout;
    const explicit = params.sha ?? fetched.releaseRevision;
    const release =
      !explicit && channel !== "dev" && fetched.releaseRemote
        ? await readGitRemoteChannelTarget({
            root: checkout,
            remote: fetched.releaseRemote,
            channel,
            runCommand: runner,
            timeoutMs: Math.max(1, deadline - Date.now()),
          })
        : undefined;
    if (release) {
      await assertGitRemoteTargetSnapshot(
        { root: checkout, runCommand: runner, timeoutMs: Math.max(1, deadline - Date.now()) },
        release,
      );
    }
    selectedTag = release?.tag;
    const ref =
      explicit ??
      (params.channel === "dev"
        ? (fetched.devSource?.revision ?? fetched.devSource?.mergeRef)
        : release?.sha);
    if (!ref) {
      throw new Error(
        params.channel === "dev"
          ? "No Git development target is available. Configure a tracking branch or select a known commit with openclaw update --sha."
          : "No Git release is available for this channel. Check that the configured release remote publishes a matching release tag, or select a known commit with openclaw update --sha.",
      );
    }
    const upstream = release?.sha ?? (await git(["rev-parse", "--verify", `${ref}^{commit}`]));
    const resolveLocalDevRevision = async (): Promise<{ sha: string; replayedRoot?: string }> => {
      // A linked or private checkout's HEAD is not the operator's dev branch.
      const main = await git(
        ["rev-parse", "--verify", "--quiet", `refs/heads/${DEV_BRANCH}^{commit}`],
        true,
      );
      if (!main || main === upstream) {
        return { sha: upstream };
      }
      const noLazyFetch = await resolveGitNoLazyFetchArgs(runner, { cwd: checkout, timeoutMs });
      const base = await git([...noLazyFetch, "merge-base", main, upstream], true);
      if (!base || base === main) {
        if (!base) {
          await params.onReplaySkipped?.(
            "Local main has no visible shared history with the update target; preparing upstream. Local branches are unchanged.",
          );
        }
        return { sha: upstream };
      }
      if (base === upstream) {
        return { sha: main }; // Upstream is already included; no rewrite is necessary.
      }
      if (!params.staging) {
        throw new Error("Replaying local main requires a candidate worktree.");
      }
      const worktreeDir = path.join(params.staging, "openclaw");
      await addGitCandidateWorktree(checkout, worktreeDir, upstream, step);
      const candidates = (
        await git(["rev-list", `--max-count=${DEV_UPDATE_CANDIDATE_LIMIT}`, upstream])
      ).split("\n");
      // A fresh clone can contain local commits without having an identity for new ones.
      const commitConfig: string[] = [];
      for (const [key, fallback] of Object.entries({
        "user.name": "OpenClaw",
        "user.email": "openclaw@localhost",
      })) {
        if (!(await git(["-C", worktreeDir, "config", "--get", key], true))) {
          commitConfig.push(`${key}=${fallback}`);
        }
      }
      const replayGit = { worktreeDir, runCommand: runner, timeoutMs };
      let conflict: { sha: string; paths: string[]; base: string } | undefined;
      let failure: UpdatePreMutationError | undefined;
      for (const sha of candidates) {
        const mergeLocalHistory = Boolean(
          await git(["rev-list", "--merges", "-1", `${sha}..${main}`]),
        );
        // Equal blobs only predict the same conflict when replay starts from the same local base.
        const replayBase =
          sha === upstream ? base : await git([...noLazyFetch, "merge-base", main, sha], true);
        if (!replayBase) {
          continue;
        }
        if (
          !mergeLocalHistory &&
          conflict?.base === replayBase &&
          (await hasSameReplayConflictObjects(replayGit, conflict, sha))
        ) {
          continue;
        }
        const replay = await replayLocalCommits({
          ...replayGit,
          sha,
          rebaseFrom: main,
          mergeLocalHistory,
          commitConfig,
          step,
          workStep: step,
        });
        if (!replay) {
          return {
            sha: await git(["-C", worktreeDir, "rev-parse", "HEAD"]),
            replayedRoot: worktreeDir,
          };
        }
        if (replay.status === "replay-timeout") {
          // A timed-out checkout may have left a partial worktree. Build this candidate in a fresh one.
          await git(["worktree", "remove", "--force", worktreeDir]);
          await params.onReplaySkipped?.(
            "Local commit replay timed out; preparing upstream. Local branches are unchanged.",
          );
          return { sha };
        }
        const failedStep = steps.findLast(isFailedUpdateStep);
        const paths = replay.replayConflictPaths;
        const detail =
          failedStep?.failureFacts?.[0]?.message ||
          failedStep?.stderrTail ||
          "Could not replay local main. The current release and local branches are unchanged.";
        if (replay.status !== "failed" || !paths?.length) {
          throw new UpdatePreMutationError(
            replay.status === "insufficient-space"
              ? "preflight-insufficient-space"
              : "preflight-no-good-commit",
            detail,
          );
        }
        failure = new UpdatePreMutationError(LOCAL_REPLAY_CONFLICT_REASON, detail);
        conflict = mergeLocalHistory ? undefined : { sha, paths, base: replayBase };
      }
      throw failure ?? new Error("No Git update candidate could be replayed.");
    };
    const revision =
      !explicit && params.channel === "dev" ? await resolveLocalDevRevision() : { sha: upstream };
    const manifest: { version: string } = JSON.parse(
      await git(["show", `${revision.sha}:package.json`]),
    );
    return { kind: "git", checkout, ...revision, version: manifest.version };
  };
  if (params.tag || params.sha || (params.channel !== "stable" && params.channel !== "beta")) {
    return resolveGit(installedRoot, runCommand);
  }
  const transferStep = (cwd: string, runner: CommandRunner): RunStepOptions => ({
    name: "git-target-transfer",
    argv: ["git"],
    cwd,
    runCommand: runner,
    timeoutMs: Math.max(1, deadline - Date.now()),
    stepIndex: 0,
    totalSteps: 1,
  });
  let cleanupFailed = false;
  const resolved = await withGitTargetInspectionRoot(
    {
      root: installedRoot,
      runCommand,
      timeoutMs,
      onWarning: () => {
        cleanupFailed = true;
      },
    },
    async (inspectionRoot, inspectionRunner) => {
      const before = await readGitTagSnapshot({
        root: inspectionRoot,
        runCommand: inspectionRunner,
        timeoutMs,
      });
      const target = await resolveGit(inspectionRoot, inspectionRunner);
      const after = await readGitTagSnapshot({
        root: inspectionRoot,
        runCommand: inspectionRunner,
        timeoutMs,
      });
      const updates = [...after]
        .filter(([ref, oid]) => before.get(ref) !== oid || ref === `refs/tags/${selectedTag}`)
        .map(([ref, oid]) => ({ ref, before: before.get(ref), after: oid }));
      const original = await inspectionRunner(["git", "-C", inspectionRoot, "rev-parse", "HEAD"], {
        timeoutMs,
      });
      assertCompleteGitCommand(original);
      if (original.code !== 0 || !isFullGitObjectId(original.stdout.trim())) {
        throw new UpdatePreMutationError(
          "git-target-lookup-failed",
          "Git could not read the retained checkout commit.",
        );
      }
      const transfer = await prepareGitCandidateTransfer({
        candidateSha: target.sha,
        beforeSha: original.stdout.trim(),
        additionalObjectRoots: updates.map((update) => update.after),
        installedRoot,
        installedRunCommand: runCommand,
        step: transferStep(inspectionRoot, inspectionRunner),
        probeTimeoutMs: Math.max(1, deadline - Date.now()),
      });
      if (transfer?.status === "error") {
        throw new UpdatePreMutationError(transfer.reason, transfer.message);
      }
      if (!transfer) {
        throw new UpdatePreMutationError(
          "git-target-lookup-failed",
          "Git could not prepare the selected release objects.",
        );
      }
      await using ownedTransfer = transfer;
      try {
        if (!(await ownedTransfer.importInto(transferStep(installedRoot, runCommand)))) {
          throw new UpdatePreMutationError(
            "git-target-lookup-failed",
            "Git could not retain the selected release objects.",
          );
        }
        return {
          ...target,
          checkout: installedRoot,
          tagRefresh: { updates, keep: ownedTransfer.keep },
        };
      } catch (error) {
        if (!hasCommandProcessCleanupError(error)) {
          await ownedTransfer.cleanup(transferStep(installedRoot, runCommand));
        }
        throw error;
      }
    },
  );
  if (cleanupFailed) {
    await releaseGitCandidateTransferKeep({
      keep: resolved.tagRefresh.keep,
      target: transferStep(installedRoot, runCommand),
      probeTimeoutMs: Math.max(1, deadline - Date.now()),
    });
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "Git target inspection cleanup failed. Retry after checking temporary storage.",
    );
  }
  return resolved;
}
