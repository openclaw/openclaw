import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import hostedGitInfo from "hosted-git-info";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
  readCommandProcessCleanup,
  readCommandProcessFailure,
  recordCommandProcessFailure,
} from "../process/exec-result.js";
import { isAbortError } from "./abort-signal.js";
import { executeGitCommand } from "./git-exec.js";
import { DEV_BRANCH } from "./update-channels.js";
import { isFullGitObjectId } from "./update-dev-target.js";
import { updateInstallRootsMatch } from "./update-install-root.js";
import type { CommandRunner } from "./update-runner-types.js";

export function isGitObservationControlError(error: unknown): boolean {
  const outcome = readCommandProcessFailure(error);
  return (
    hasCommandProcessCleanupError(error) ||
    collectNestedErrorCandidates(error).some(isAbortError) ||
    outcome?.termination === "signal" ||
    outcome?.killIssuedByAbort === true ||
    outcome?.outputLimitExceeded === true
  );
}

export function ignoreUnavailableGitObservation(error: unknown, signal?: AbortSignal): null {
  if (isGitObservationControlError(error)) {
    throw error;
  }
  signal?.throwIfAborted();
  return null;
}

export async function assertSettledGitResult(
  result: Awaited<ReturnType<CommandRunner>>,
  signal?: AbortSignal,
): Promise<void> {
  const cleanup = await readCommandProcessCleanup(result)?.catch((cause: unknown) => {
    throw new CommandProcessCleanupError({ cause });
  });
  if ((cleanup ?? result.cleanup) === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  signal?.throwIfAborted();
  const interrupted =
    result.termination !== "timeout" &&
    result.termination !== "no-output-timeout" &&
    (result.termination === "signal" ||
      Boolean(result.signal) ||
      result.code === 130 ||
      result.code === 143);
  if (
    interrupted ||
    result.code === null ||
    result.killed ||
    (result.termination && result.termination !== "exit")
  ) {
    throw recordCommandProcessFailure(new Error("Git observation did not complete"), {
      pid: result.pid,
      code: result.code,
      cleanup: cleanup ?? result.cleanup,
      termination: interrupted ? "signal" : (result.termination ?? "exit"),
      killIssuedByAbort: result.killIssuedByAbort,
      outputLimitExceeded: result.outputLimitExceeded,
    });
  }
}

export async function assertCompleteGitResult(
  result: Awaited<ReturnType<CommandRunner>>,
  signal?: AbortSignal,
): Promise<void> {
  await assertSettledGitResult(result, signal);
  if (result.outputLimitExceeded || result.stdoutTruncatedBytes || result.stderrTruncatedBytes) {
    throw recordCommandProcessFailure(new Error("Git observation did not complete"), {
      pid: result.pid,
      code: result.code,
      cleanup: result.cleanup,
      termination: result.termination ?? "exit",
      outputLimitExceeded: true,
    });
  }
}

export async function settleGitObservations<const T extends readonly unknown[]>(
  observations: T,
  signal?: AbortSignal,
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  const settled = await Promise.allSettled(observations);
  const failures = settled.filter((result) => result.status === "rejected");
  const failure =
    failures.find((result) => hasCommandProcessCleanupError(result.reason)) ??
    failures.find((result) => isGitObservationControlError(result.reason));
  if (failure) {
    throw failure.reason;
  }
  signal?.throwIfAborted();
  if (failures.length) {
    throw failures[0]!.reason;
  }
  // SAFETY: allSettled preserves tuple order and length; every rejection was thrown above.
  return settled.map((result) => (result.status === "fulfilled" ? result.value : undefined)) as {
    -readonly [P in keyof T]: Awaited<T[P]>;
  };
}

export type GitFetchTarget = { remote: string; mergeRef: string };
export type GitUpdateSourceHint = { root: string; sha: string; upstreamRef?: string };
export type GitUpdateFetchTarget = GitFetchTarget & {
  revision?: string;
  upstreamSource: "tracking" | "receipt";
};
const updateLog = createSubsystemLogger("update");

const DEV_COMMIT_LIMIT = 5;
const DEV_COMMIT_SUBJECT_MAX_LENGTH = 120;
const DEV_COMMIT_LOG_MAX_OUTPUT_BYTES = 8 * 1024;

export async function readGitUpdateFetchTarget(
  readGit: (...args: string[]) => Promise<string | null>,
  branch: string,
  useDevDefault = false,
  legacy?: {
    root: string;
    sha: string | null;
    receipt: GitUpdateSourceHint | null;
    fetchRemote: boolean;
  },
): Promise<GitUpdateFetchTarget | null> {
  const [remote, mergeRefs] = await settleGitObservations([
    readGit("config", "--get", `branch.${branch}.remote`),
    readGit("config", "--get-all", `branch.${branch}.merge`),
  ]);
  const mergeRef = mergeRefs?.split("\n")[0];
  if (remote && mergeRef) {
    return { remote, mergeRef, upstreamSource: "tracking" };
  }
  const currentBranch =
    useDevDefault || legacy?.receipt?.upstreamRef
      ? await readGit("rev-parse", "--abbrev-ref", "HEAD")
      : null;
  const receipt = legacy?.receipt;
  if (currentBranch === "HEAD" && receipt?.upstreamRef) {
    const receiptSha = receipt.sha.trim().toLowerCase();
    if (
      legacy?.sha &&
      updateInstallRootsMatch(legacy.root, receipt.root) &&
      /^[0-9a-f]{7,64}$/u.test(receiptSha) &&
      (legacy.sha.toLowerCase() === receiptSha ||
        (receiptSha.length < legacy.sha.length &&
          (await readGit("rev-parse", "--disambiguate=" + receiptSha)) ===
            legacy.sha.toLowerCase()))
    ) {
      const hint = await readGitRefFetchTarget(readGit, receipt.upstreamRef, legacy.fetchRemote);
      if (hint) {
        return { ...hint, upstreamSource: "receipt" };
      }
    }
    updateLog.warn(
      "Ignoring an unusable or stale Git update source hint; using current repository policy.",
    );
  }
  if (!useDevDefault || remote || mergeRefs) {
    return null;
  }
  const localMain = await readGit("show-ref", "--verify", "refs/heads/" + DEV_BRANCH);
  if (!currentBranch || (currentBranch !== "HEAD" && localMain)) {
    return null;
  }
  let defaultRemote: string | undefined;
  if (await readGit("remote", "get-url", "--", "origin")) {
    defaultRemote = "origin";
  } else if (!localMain) {
    const remotes = (await readGit("remote"))?.split("\n").filter(Boolean) ?? [];
    if (remotes.length === 1) {
      defaultRemote = remotes[0];
    }
  }
  return defaultRemote
    ? { remote: defaultRemote, mergeRef: "refs/heads/" + DEV_BRANCH, upstreamSource: "tracking" }
    : null;
}

export async function resolveGitUpdateTrackingRef(
  readGit: (...args: string[]) => Promise<string | null>,
  branch: string,
  target: GitFetchTarget & { revision?: string },
): Promise<string | null> {
  if (target.revision) {
    return target.revision;
  }
  return readGit(
    "-c",
    `branch.${branch}.remote=${target.remote}`,
    "-c",
    `branch.${branch}.merge=${target.mergeRef}`,
    "rev-parse",
    "--symbolic-full-name",
    `${branch}@{upstream}`,
  );
}

function gitRefSpellings(ref: string): string[] {
  return [
    ref,
    "refs/" + ref,
    "refs/tags/" + ref,
    "refs/heads/" + ref,
    "refs/remotes/" + ref,
    "refs/remotes/" + ref + "/HEAD",
  ];
}

function matchRefspec(pattern: string, ref: string): string | undefined {
  const star = pattern.indexOf("*");
  if (star < 0) {
    return pattern === ref ? "" : undefined;
  }
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return ref.startsWith(prefix) &&
    ref.endsWith(suffix) &&
    ref.length >= prefix.length + suffix.length
    ? ref.slice(prefix.length, ref.length - suffix.length)
    : undefined;
}

export async function readGitRefFetchTarget(
  readGit: (...args: string[]) => Promise<string | null>,
  display: string,
  fetchRemote: boolean,
): Promise<(GitFetchTarget & { revision: string }) | null> {
  const resolved = await readGit(
    "rev-parse",
    "--symbolic-full-name",
    "--verify",
    "--end-of-options",
    display,
  );
  const spellings = display.startsWith("refs/") ? [display] : gitRefSpellings(display).slice(1);
  const revisions = resolved
    ? [resolved]
    : (
        await settleGitObservations(
          spellings.map((ref) => readGit("check-ref-format", "--normalize", ref)),
        )
      ).filter((ref): ref is string => Boolean(ref));
  const refspecs =
    (await readGit("config", "--get-regexp", "^remote\\..*\\.fetch$"))?.split("\n") ?? [];
  const targets = refspecs.flatMap((line) => {
    const [, remote, source, destination] =
      /^remote\.(.+)\.fetch \+?([^:]*):(.+)$/.exec(line) ?? [];
    const mappedDestination =
      destination && !destination.includes("*") && !destination.startsWith("refs/")
        ? /^(?:heads|tags|remotes)\//u.test(destination)
          ? "refs/" + destination
          : "refs/heads/" + destination
        : destination;
    return revisions.flatMap((revision) => {
      const matched = mappedDestination ? matchRefspec(mappedDestination, revision) : undefined;
      return remote && source !== undefined && matched !== undefined
        ? [{ remote, mergeRef: source.replace("*", () => matched), revision }]
        : [];
    });
  });
  const isExcluded = (target: GitFetchTarget, source = target.mergeRef) => {
    const prefix = "remote." + target.remote + ".fetch ^";
    return refspecs.some(
      (line) =>
        line.startsWith(prefix) && matchRefspec(line.slice(prefix.length), source) !== undefined,
    );
  };
  const eligible = targets.filter((target) => !isExcluded(target));
  let unique = [...new Map(eligible.map((target) => [JSON.stringify(target), target])).values()];
  if (targets.length === 0 && resolved?.startsWith("refs/heads/")) {
    return { remote: ".", mergeRef: resolved, revision: resolved };
  }
  if (
    unique.length > 1 &&
    (resolved ||
      display.startsWith("refs/") ||
      new Set(unique.map((target) => target.remote)).size !== 1 ||
      new Set(unique.map((target) => target.revision)).size !== unique.length)
  ) {
    return null;
  }
  if (unique.length === 1 && isFullGitObjectId(unique[0]!.mergeRef)) {
    const format = await readGit("rev-parse", "--show-object-format");
    const hexLength = format === "sha256" ? 64 : format === "sha1" ? 40 : null;
    if (unique[0]!.mergeRef.length === hexLength) {
      return unique[0] ?? null;
    }
  }
  if (fetchRemote && unique.length > 0) {
    const remote = unique[0]!.remote;
    const advertised = await readGit(
      "ls-remote",
      "--",
      remote,
      ...new Set(
        unique.flatMap((target) =>
          gitRefSpellings(!target.mergeRef || target.mergeRef === "@" ? "HEAD" : target.mergeRef),
        ),
      ),
    );
    if (advertised !== null) {
      const refs = new Set(advertised.split("\n").map((line) => line.split("\t")[1]));
      unique = unique.filter((target) => {
        const source = gitRefSpellings(
          !target.mergeRef || target.mergeRef === "@" ? "HEAD" : target.mergeRef,
        ).find((ref) => refs.has(ref));
        return source !== undefined && !isExcluded(target, source);
      });
    }
  }
  return unique.length === 1 ? (unique[0] ?? null) : null;
}

export async function resolveGitRepositoryMetadata(
  readGit: (...args: string[]) => Promise<string | null>,
  target: GitFetchTarget | null,
): Promise<{ repositoryUrl?: string }> {
  const remote = target?.remote;
  const remoteUrl =
    remote && remote !== "." ? await readGit("remote", "get-url", "--", remote) : null;
  const repository =
    remoteUrl && /^(?:(?:https?|ssh|git):\/\/|git@github\.com:)/u.test(remoteUrl)
      ? hostedGitInfo.fromUrl(remoteUrl)
      : undefined;
  const repositoryUrl =
    repository?.type === "github" ? repository.browse({ noCommittish: true }) : undefined;
  return repositoryUrl ? { repositoryUrl } : {};
}

export async function resolveDevGitCommits(params: {
  root: string;
  currentSha: string;
  upstreamSha: string;
  signal: AbortSignal;
}): Promise<Array<{ sha: string; subject: string }>> {
  const result = await executeGitCommand(
    params.root,
    [
      "log",
      "--format=%h%x09%s",
      `--max-count=${DEV_COMMIT_LIMIT}`,
      `${params.currentSha}..${params.upstreamSha}`,
    ],
    {
      timeoutMs: 2500,
      operation: "update.inspect",
      signal: params.signal,
      killProcessTree: true,
      maxOutputBytes: { stdout: DEV_COMMIT_LOG_MAX_OUTPUT_BYTES, stderr: 1024 },
    },
  )
    .then(async (observation) => {
      await assertSettledGitResult(observation, params.signal);
      return observation;
    })
    .catch((error: unknown) => ignoreUnavailableGitObservation(error, params.signal));
  if (
    !result ||
    result.code !== 0 ||
    result.termination !== "exit" ||
    result.outputLimitExceeded ||
    result.stdoutTruncatedBytes ||
    result.stderrTruncatedBytes
  ) {
    return [];
  }
  return result.stdout
    .split("\n")
    .flatMap((line) => {
      const separator = line.indexOf("\t");
      const sha = separator < 0 ? "" : line.slice(0, separator).trim();
      if (!sha) {
        return [];
      }
      return [
        {
          sha,
          subject: line
            .slice(separator + 1)
            .trim()
            .slice(0, DEV_COMMIT_SUBJECT_MAX_LENGTH),
        },
      ];
    })
    .slice(0, DEV_COMMIT_LIMIT);
}
