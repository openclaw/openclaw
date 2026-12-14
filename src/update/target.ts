import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";
import process from "node:process";
import { validRange } from "semver";
import { readArchiveEntry } from "../infra/archive.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { gitCommandArgv, gitReadOnlyEnvironment } from "../infra/git-exec.js";
import { packNpmSpecToArchive, withInstallWorkspace } from "../infra/install-source-utils.js";
import { isExactRegistryVersion } from "../infra/npm-registry-spec.js";
import { normalizePackageTagInput } from "../infra/package-tag.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { captureRuntimeWorkerSource } from "../infra/runtime-worker-generation.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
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
// npm pack always writes comma-free names such as `openclaw-2027.1.2.tgz`; the
// staged copy must stay installable under the same lifecycle allowlist rules.
const STAGED_ARCHIVE_NAME = "openclaw.tgz";

type LocalArchiveReadReply =
  | { kind: "manifest"; manifestBase64: string }
  | { kind: "missing" }
  | { kind: "error"; message: string };

function parseLocalArchiveReply(raw: string): LocalArchiveReadReply | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const reply = parsed as Partial<LocalArchiveReadReply>;
  if (reply.kind === "manifest" && typeof reply.manifestBase64 === "string") {
    return { kind: "manifest", manifestBase64: reply.manifestBase64 };
  }
  if (reply.kind === "missing") {
    return { kind: "missing" };
  }
  if (reply.kind === "error") {
    return { kind: "error", message: String(reply.message ?? "unknown error") };
  }
  return undefined;
}

function startLocalArchiveWorker(params: {
  source: string;
  archivePath: string;
  staged: boolean;
}): { reply: Promise<LocalArchiveReadReply>; abandon: () => void } {
  const request = JSON.stringify({
    source: params.source,
    archivePath: params.archivePath,
    staged: params.staged,
    entryPath: PACKAGE_MANIFEST_ENTRY,
    maxBytes: PACKAGE_MANIFEST_MAX_BYTES,
  });
  const { moduleUrl } = captureRuntimeWorkerSource(
    resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.updateLocalArchiveRead),
  );
  const child = spawn(process.execPath, [...resolveRuntimeWorkerArgv(moduleUrl), request], {
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  // The worker holds the event loop open while its reply is still owed: unref'ing up front
  // would let a caller with nothing else pending exit before the manifest arrives.
  const reply = new Promise<LocalArchiveReadReply>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (value: LocalArchiveReadReply) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
    const failed = {
      kind: "error" as const,
      message: "The local archive reader could not be started.",
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.on("error", () => finish(failed));
    child.on("close", () => {
      finish(parseLocalArchiveReply(Buffer.concat(chunks).toString("utf8")) ?? failed);
    });
  });
  return {
    reply,
    // Node cannot cancel a filesystem call once it is in flight, and the process cannot
    // exit while one is pending: `process.exit()` waits for it too. When the budget runs
    // out the worker is dropped out of the event loop instead of being awaited, so an
    // update on a mount that never answers terminates at the budget instead of when the
    // mount finally replies. A worker blocked in the kernel cannot be reaped any earlier,
    // which is why awaiting its exit is not an option. `unref` is the load-bearing part,
    // not the signal: measured 2139 ms versus 12322 ms for a detached-but-referenced child.
    abandon: () => {
      child.kill("SIGKILL");
      child.unref();
      if (child.stdout instanceof Socket) {
        child.stdout.unref();
      }
    },
  };
}

async function readLocalPackageArchive(
  spec: string,
  stagingDir: string | undefined,
  deadlineMs: number,
): Promise<{ archivePath: string; manifestBytes: Buffer } | null> {
  const source = spec.startsWith("file:") ? spec.slice(5) : spec;
  if (!path.isAbsolute(source) || !/\.(?:tgz|tar\.gz)$/iu.test(source)) {
    return null;
  }
  const archivePath = stagingDir ? path.join(stagingDir, STAGED_ARCHIVE_NAME) : source;
  const worker = startLocalArchiveWorker({
    source,
    archivePath,
    staged: stagingDir !== undefined,
  });
  const local = await awaitWithinDeadline(() => worker.reply, deadlineMs);
  if (local === ABSOLUTE_DEADLINE_EXPIRED) {
    worker.abandon();
    if (stagingDir) {
      await fs.rm(archivePath, { force: true });
    }
    throw new Error(LOCAL_ARCHIVE_TIMEOUT_MESSAGE);
  }
  if (local.kind === "missing") {
    return null;
  }
  if (local.kind === "error") {
    if (stagingDir) {
      await fs.rm(archivePath, { force: true });
    }
    if (Date.now() >= deadlineMs) {
      throw new Error(LOCAL_ARCHIVE_TIMEOUT_MESSAGE);
    }
    return null;
  }
  return { archivePath, manifestBytes: Buffer.from(local.manifestBase64, "base64") };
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
        const local = await readLocalPackageArchive(
          spec,
          params.staging ? cwd : undefined,
          deadline,
        );
        let archivePath: string;
        let manifestBytes: Buffer;
        if (local) {
          archivePath = local.archivePath;
          manifestBytes = local.manifestBytes;
        } else {
          const remainingMs = Math.max(1, deadline - Date.now());
          const packed = await packNpmSpecToArchive({
            spec,
            cwd,
            timeoutMs: remainingMs,
            workTimeoutMs: remainingMs,
          });
          if (!packed.ok) {
            throw new Error(packed.error);
          }
          archivePath = packed.archivePath;
          manifestBytes = await readArchiveEntry(archivePath, PACKAGE_MANIFEST_ENTRY, {
            maxBytes: PACKAGE_MANIFEST_MAX_BYTES,
          });
        }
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
