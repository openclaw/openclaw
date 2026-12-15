import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";
import { validRange } from "semver";
import { readArchiveEntry } from "../infra/archive.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { gitCommandArgv, gitReadOnlyEnvironment } from "../infra/git-exec.js";
import { packNpmSpecToArchive, withInstallWorkspace } from "../infra/install-source-utils.js";
import { isExactRegistryVersion } from "../infra/npm-registry-spec.js";
import { normalizePackageTagInput } from "../infra/package-tag.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { captureRuntimeWorkerSource } from "../infra/runtime-worker-generation.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import { parseOpenClawReleaseVersion } from "../infra/semver.js";
import { DEV_BRANCH, type UpdateChannel } from "../infra/update-channels.js";
import { fetchNpmTagVersion, resolveNpmChannelTag } from "../infra/update-check.js";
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
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { resolveGitReleaseCheckout } from "./git-wrapper.js";

export type UpdateTarget = {
  version: string;
  engines?: { node?: string };
  schemaVersions?: OpenClawSchemaVersions;
} & (
  | { kind: "git"; checkout: string; sha: string; replayedRoot?: string }
  | { kind: "package"; spec: string; archivePath?: string }
);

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

export function resolveTargetKind(
  installed: UpdateTarget["kind"],
  requestedChannel?: UpdateChannel,
): UpdateTarget["kind"] {
  return requestedChannel === "stable" || requestedChannel === "beta" ? "package" : installed;
}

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
  const argv = gitCommandArgv(checkout, ["worktree", "add", "--detach", releaseRoot, sha]);
  const result = await runStep(step("worktree", argv, checkout));
  if (isFailedUpdateStep(result)) {
    throw new Error(result.stderrTail || "Could not create the candidate Git worktree.");
  }
}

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
    const tree = await git(["ls-tree", "--name-only", sha, "--", marker]);
    if (tree.termination === "exit" && tree.code === 0 && !tree.stdout) {
      return false;
    }
    throw new Error(tree.stderr || probe.stderr || "Git could not read the release-check file.");
  }
  throw new Error(probe.stderr || `Git lookup ended: ${probe.termination}`);
}

const PACKAGE_MANIFEST_ENTRY = "package/package.json";
const PACKAGE_MANIFEST_MAX_BYTES = 1024 * 1024;
const LOCAL_ARCHIVE_TIMEOUT_MESSAGE =
  "Reading the local update archive exceeded the update timeout; try again or raise the update timeout.";
// npm's lifecycle allowlist rejects the comma in a name like `openclaw,preview.tgz`.
const STAGED_ARCHIVE_NAME = "openclaw.tgz";

type PackageArchive = { archivePath: string; manifestBytes: Buffer };

async function readLocalPackageArchive(
  spec: string,
  stagingDir: string | undefined,
  deadlineMs: number,
): Promise<PackageArchive | null> {
  const source = spec.startsWith("file:") ? spec.slice(5) : spec;
  if (!path.isAbsolute(source) || !/\.(?:tgz|tar\.gz)$/iu.test(source)) {
    return null;
  }
  const archivePath = stagingDir ? path.join(stagingDir, STAGED_ARCHIVE_NAME) : source;
  const { moduleUrl } = captureRuntimeWorkerSource(
    resolveRuntimeProcessEntrypointUrl("updateLocalArchiveRead"),
  );
  const child = spawn(
    process.execPath,
    [
      ...resolveRuntimeWorkerArgv(moduleUrl),
      source,
      archivePath,
      PACKAGE_MANIFEST_ENTRY,
      String(PACKAGE_MANIFEST_MAX_BYTES),
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  const chunks: Buffer[] = [];
  // Resolving twice is a no-op, so a spawn failure needs no settled guard.
  const reply = new Promise<Buffer | null>((resolve) => {
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? Buffer.concat(chunks) : null));
  });
  const read = await awaitWithinDeadline(() => reply, deadlineMs);
  if (read === ABSOLUTE_DEADLINE_EXPIRED || read === null) {
    const timedOut = read === ABSOLUTE_DEADLINE_EXPIRED;
    if (timedOut) {
      // An in-flight filesystem call cannot be cancelled and holds this process until the mount
      // answers, so both handles are unreferenced rather than awaited. Measured on a real held
      // lookup: child.unref() alone still exits at 12252ms; unreferencing stdout too, 2104ms.
      child.kill("SIGKILL");
      child.unref();
      if (child.stdout instanceof Socket) {
        child.stdout.unref();
      }
    }
    // The source is only ever read in place, so removing it is never an option.
    if (stagingDir) {
      await fs.rm(archivePath, { force: true });
    }
    if (timedOut || Date.now() >= deadlineMs) {
      throw new Error(LOCAL_ARCHIVE_TIMEOUT_MESSAGE);
    }
    return null;
  }
  return { archivePath, manifestBytes: read };
}

/** Packs a registry spec with `npm pack` and reads its manifest within the update deadline. */
async function packSpecToArchive(
  spec: string,
  cwd: string,
  deadlineMs: number,
): Promise<PackageArchive> {
  const timeoutMs = Math.max(1, deadlineMs - Date.now());
  const packed = await packNpmSpecToArchive({
    spec,
    cwd,
    timeoutMs,
    workTimeoutMs: timeoutMs,
  });
  if (!packed.ok) {
    throw new Error(packed.error);
  }
  return {
    archivePath: packed.archivePath,
    manifestBytes: await readArchiveEntry(packed.archivePath, PACKAGE_MANIFEST_ENTRY, {
      maxBytes: PACKAGE_MANIFEST_MAX_BYTES,
    }),
  };
}

export async function resolveTarget(params: {
  kind: UpdateTarget["kind"];
  channel: UpdateChannel;
  checkout?: string;
  tag?: string;
  sha?: string;
  timeoutMs?: number;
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
      if (spec.startsWith("file:")) {
        spec = `file:${path.resolve(spec.slice(5))}`;
      } else if (spec.startsWith(".") || path.isAbsolute(spec)) {
        spec = path.resolve(spec);
      }
      const deadline = Date.now() + timeoutMs;
      const readTarget = async (cwd: string): Promise<UpdateTarget> => {
        const { archivePath, manifestBytes } =
          (await readLocalPackageArchive(spec, params.staging ? cwd : undefined, deadline)) ??
          (await packSpecToArchive(spec, cwd, deadline));
        const manifest: { name?: string; version?: string; engines?: { node?: string } } =
          JSON.parse(manifestBytes.toString("utf8"));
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
  const resolveLocalDevRevision = async (): Promise<{ sha: string; replayedRoot?: string }> => {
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
      return { sha: main };
    }
    if (!params.staging) {
      throw new Error("Replaying local main requires a candidate worktree.");
    }
    const worktreeDir = path.join(params.staging, "openclaw");
    await addGitCandidateWorktree(checkout, worktreeDir, upstream, step);
    const candidates = (
      await git(["rev-list", `--max-count=${DEV_UPDATE_CANDIDATE_LIMIT}`, upstream])
    ).split("\n");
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
  const manifest: { version: string; engines?: { node?: string } } = JSON.parse(
    await git(["show", `${revision.sha}:package.json`]),
  );
  return {
    kind: "git",
    checkout,
    ...revision,
    version: manifest.version,
    engines: manifest.engines,
    schemaVersions: parsePackageOpenClawSchemaVersions(manifest),
  };
}
