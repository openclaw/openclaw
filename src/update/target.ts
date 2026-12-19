import fs from "node:fs/promises";
import path from "node:path";
import { validRange } from "semver";
import { readArchiveEntry } from "../infra/archive.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { gitCommandArgv, gitReadOnlyEnvironment } from "../infra/git-exec.js";
import { packNpmSpecToArchive, withInstallWorkspace } from "../infra/install-source-utils.js";
import { isExactRegistryVersion } from "../infra/npm-registry-spec.js";
import { normalizePackageTagInput } from "../infra/package-tag.js";
import { parseOpenClawReleaseVersion } from "../infra/semver.js";
import { DEV_BRANCH, type UpdateChannel } from "../infra/update-channels.js";
import { fetchNpmTagVersion, resolveNpmChannelTag } from "../infra/update-check.js";
import { resolveDevUpdateBranchGuard } from "../infra/update-dev-branch.js";
import { isFullGitObjectId } from "../infra/update-dev-target.js";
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
import { fetchGitUpdateTarget, selectChannelTag } from "../infra/update-runner-git-target.js";
import type { RunStepOptions } from "../infra/update-runner-types.js";
import type { UpdateStepResult } from "../infra/update-step-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";
import { resolveGitReleaseCheckout } from "./git-wrapper.js";

export type UpdateTarget =
  | { kind: "git"; checkout: string; sha: string; version: string; replayedRoot?: string }
  | {
      kind: "package";
      spec: string;
      version: string;
      engines?: { node?: string };
      schemaVersions?: OpenClawSchemaVersions;
      archivePath?: string;
    };

export function localGitCommit(opts: {
  restart: boolean;
  channel?: UpdateChannel | null;
  sha?: string;
}) {
  return !opts.restart && !opts.channel && opts.sha && isFullGitObjectId(opts.sha)
    ? opts.sha
    : undefined;
}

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

/** A replay may have the same contents as the serving build but a new commit timestamp. */
export async function gitTargetIsCurrent(
  target: Extract<UpdateTarget, { kind: "git" }>,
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
      type Manifest = { name?: string; version?: string; engines?: { node?: string } };
      const read = async (archivePath: string) => {
        const entry = await readArchiveEntry(archivePath, "package/package.json", {
          maxBytes: 1 << 20,
        });
        return { archivePath, manifest: JSON.parse(entry.toString("utf8")) as Manifest }; // SAFETY: name/version are checked below.
      };
      const readTarget = async (cwd: string): Promise<UpdateTarget> => {
        const local = spec.replace(/^file:/u, "");
        const staged = path.join(cwd, "openclaw.tgz");
        let archive =
          path.isAbsolute(local) && /\.(?:tgz|tar\.gz)$/iu.test(local)
            ? await fs
                .copyFile(local, staged)
                .then(() => read(staged))
                .catch(() => undefined)
            : undefined;
        if (!archive) {
          const packed = await packNpmSpecToArchive({
            spec,
            cwd,
            timeoutMs,
            workTimeoutMs: timeoutMs,
          });
          if (!packed.ok) {
            throw new Error(packed.error);
          }
          archive = await read(packed.archivePath);
        }
        const { archivePath, manifest } = archive;
        if (manifest.name !== "openclaw" || !manifest.version) {
          throw new Error("The update artifact must contain the openclaw package and a version.");
        }
        return {
          kind: "package",
          spec,
          ...(params.staging ? { archivePath } : {}),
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
  const deadline = Date.now() + timeoutMs;
  const checkout = params.tag
    ? await resolveGitReleaseCheckout(params.checkout, params.checkout, timeoutMs)
    : params.checkout;
  const runCommand: RunStepOptions["runCommand"] = (argv, options) =>
    runCommandWithTimeout(argv, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? timeoutMs, Math.max(1, deadline - Date.now())),
      killProcessTree: true,
    });
  const git = async (args: string[], allowMissing = false) => {
    const result = await runCommand(gitCommandArgv(checkout, args), {});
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
    runCommand,
    stepIndex: steps.length,
    totalSteps: 1,
    results: steps,
  });
  // Refuse a dev update that would silently retarget the install away from its own line
  // (this is the release route used by `openclaw update` and by `gateway update.run`).
  const updateBranchRefusal = await resolveDevUpdateBranchGuard({
    channel: params.channel,
    hasDevTarget: params.sha !== undefined || params.tag !== undefined,
    currentBranch: await git(["rev-parse", "--abbrev-ref", "HEAD"]),
    readGitConfig: async (key) => {
      const result = await runCommandWithTimeout(["git", "-C", checkout, "config", "--get", key], {
        timeoutMs,
        killProcessTree: true,
      });
      return result.code === 0 ? result.stdout.trim() || null : null;
    },
  });
  if (updateBranchRefusal) {
    steps.push({
      name: "update-branch-guard",
      command: "git rev-parse --abbrev-ref HEAD",
      cwd: checkout,
      durationMs: 0,
      exitCode: 1,
      stderrTail: updateBranchRefusal.message,
    });
    throw new Error(`${updateBranchRefusal.reason}: ${updateBranchRefusal.message}`);
  }
  const fetched = await fetchGitUpdateTarget({
    root: checkout,
    channel: params.sha ? "dev" : params.tag ? "stable" : params.channel,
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
  const explicit = params.sha ?? fetched.releaseRevision;
  const ref =
    explicit ??
    (params.channel === "dev"
      ? (fetched.devSource?.revision ?? fetched.devSource?.mergeRef)
      : selectChannelTag((await git(["tag", "--list", "v*"])).split("\n"), params.channel));
  if (!ref) {
    throw new Error("No Git release is available for this channel.");
  }
  const upstream = await git(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (params.sha && isFullGitObjectId(params.sha) && upstream !== params.sha.toLowerCase()) {
    throw new Error("The requested SHA must identify a Git commit.");
  }
  const resolveLocalDevRevision = async (): Promise<{ sha: string; replayedRoot?: string }> => {
    // A linked or private checkout's HEAD is not the operator's dev branch.
    const main = await git(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${DEV_BRANCH}^{commit}`],
      true,
    );
    if (!main || main === upstream) {
      return { sha: upstream };
    }
    const noLazyFetch = await resolveGitNoLazyFetchArgs(runCommand, { cwd: checkout, timeoutMs });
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
    const replayGit = { worktreeDir, runCommand, timeoutMs };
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
}
