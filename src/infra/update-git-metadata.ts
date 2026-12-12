import path from "node:path";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import hostedGitInfo from "hosted-git-info";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
  recordCommandProcessFailure,
  type SpawnResult,
} from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { settleCurrentReadPreparations } from "../shared/current-read-authority.js";
import { isAbortError } from "./abort-signal.js";
import { createGitCommandError, executeGitCommand } from "./git-exec.js";
import { DEV_BRANCH } from "./update-channels.js";
import { isFullGitObjectId } from "./update-dev-target.js";
import { updateInstallRootsMatch } from "./update-install-root.js";
import { UpdatePreMutationError } from "./update-pre-mutation-error.js";
import type { CommandRunner } from "./update-runner-types.js";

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

/** Join owned reads before prioritizing cleanup uncertainty and cancellation. */
export async function settleGitObservations<T extends readonly unknown[]>(
  preparations: T,
  signal?: AbortSignal,
): Promise<{ -readonly [P in keyof T]: PromiseSettledResult<Awaited<T[P]>> }> {
  const observations = await Promise.allSettled(preparations);
  const failures = observations.flatMap((observation) =>
    observation.status === "rejected" ? [observation.reason as unknown] : [],
  );
  const cleanupFailure = failures.find(hasCommandProcessCleanupError);
  if (cleanupFailure !== undefined) {
    throw toErrorObject(cleanupFailure, "Git inspection cleanup failed");
  }
  signal?.throwIfAborted();
  const controlFailure = failures.find(
    (failure) =>
      isAbortError(failure) || readCommandProcessFailure(failure)?.termination === "signal",
  );
  if (controlFailure !== undefined) {
    throw toErrorObject(controlFailure, "Git inspection interrupted");
  }
  return observations;
}

/** Keep ordinary result typing after the Git lifecycle failures have been prioritized. */
export async function settleGitReadPreparations<T extends readonly unknown[]>(
  preparations: T,
  signal?: AbortSignal,
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  await settleGitObservations(preparations, signal);
  return await settleCurrentReadPreparations(preparations);
}

/** A resolved native signal is still a control failure, never partial metadata. */
export function assertGitCommandNotSignaled(
  result: Awaited<ReturnType<CommandRunner>> &
    Partial<Pick<SpawnResult, "pid" | "cleanup" | "killIssuedByAbort">>,
): void {
  if (result.termination !== "signal") {
    return;
  }
  throw recordCommandProcessFailure(
    createGitCommandError("Git inspection", {
      // Config and remote output may contain credentials; control diagnostics need only status.
      stdout: "",
      stderr: "",
      code: result.code,
      signal: result.signal ?? null,
      killed: result.killed ?? false,
      termination: "signal",
      outputLimitExceeded: result.outputLimitExceeded,
    }),
    {
      pid: result.pid,
      code: result.code,
      cleanup: result.cleanup,
      termination: "signal",
      killIssuedByAbort: result.killIssuedByAbort,
      outputLimitExceeded: result.outputLimitExceeded,
    },
  );
}

/** Machine-readable Git data cannot be recovered from a diagnostic tail or partial command. */
export function assertCompleteGitMetadata(
  result: Pick<
    Awaited<ReturnType<CommandRunner>>,
    | "outputLimitExceeded"
    | "stdoutTruncatedBytes"
    | "stderrTruncatedBytes"
    | "killed"
    | "signal"
    | "termination"
  >,
) {
  if (
    result.outputLimitExceeded ||
    result.stdoutTruncatedBytes ||
    result.stderrTruncatedBytes ||
    result.killed ||
    result.signal ||
    (result.termination && result.termination !== "exit")
  ) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "Git returned incomplete metadata. Check repository access and retry the update.",
    );
  }
}

/** Full native results preserve control failure before metadata completeness is classified. */
export function assertCompleteGitCommand(
  result: Parameters<typeof assertGitCommandNotSignaled>[0],
): void {
  assertGitCommandNotSignaled(result);
  assertCompleteGitMetadata(result);
}

/** Git config uses a complete, empty exit 1 to report an unset key. */
export function isUnsetGitConfigRead(
  result: Pick<
    Awaited<ReturnType<CommandRunner>>,
    "code" | "stdout" | "stderr" | "termination" | "killed" | "outputLimitExceeded"
  >,
): boolean {
  return (
    result.code === 1 &&
    (!result.termination || result.termination === "exit") &&
    !result.killed &&
    !result.outputLimitExceeded &&
    !result.stdout.trim() &&
    !result.stderr.trim()
  );
}

/** The checkout a release is a worktree of. */
export async function resolveGitReleaseCheckout(
  release: string,
  fallback: string,
  timeoutMs: number,
  runCommand: CommandRunner = runCommandWithTimeout,
) {
  const deadline = performance.now() + timeoutMs;
  const unavailable = (cause?: unknown) =>
    new UpdatePreMutationError(
      "git-target-lookup-failed",
      "Git could not inspect the release checkout's common directory. Check repository access and retry the update.",
      { cause },
    );
  const read = async (root: string, args: string[]) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      throw unavailable();
    }
    const result = await runCommand(["git", "-C", root, ...args], {
      timeoutMs: remaining,
      terminateOnOutputLimit: true,
    }).catch((error: unknown) => {
      if (
        error instanceof UpdatePreMutationError ||
        hasCommandProcessCleanupError(error) ||
        isAbortError(error) ||
        readCommandProcessFailure(error)?.termination === "signal"
      ) {
        throw error;
      }
      throw unavailable(error);
    });
    assertCompleteGitCommand(result);
    if (result.code !== 0) {
      throw unavailable();
    }
    return result.stdout;
  };
  const commonDir = (
    await read(release, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).replace(/\r?\n$/u, "");
  if (!commonDir || !path.isAbsolute(commonDir)) {
    throw unavailable();
  }
  if (path.basename(commonDir) !== ".git") {
    return fallback;
  }
  const candidate = path.dirname(commonDir);
  // A bare repository can itself be named .git. Only Git's positive worktree facts
  // make its parent an update source; otherwise keep the admitted checkout.
  const lines = (
    await read(candidate, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--is-bare-repository",
      "--is-inside-work-tree",
      "--show-prefix",
    ])
  ).split(/\r?\n/u);
  if (
    lines.length !== 5 ||
    lines[4] !== "" ||
    !path.isAbsolute(lines[0]!) ||
    !["true", "false"].includes(lines[1]!) ||
    !["true", "false"].includes(lines[2]!)
  ) {
    throw unavailable();
  }
  return updateInstallRootsMatch(lines[0]!, commonDir) &&
    lines[1] === "false" &&
    lines[2] === "true" &&
    lines[3] === ""
    ? candidate
    : fallback;
}

/** Git's storage format determines whether an object ID is complete. */
export async function readGitObjectIdLength(
  readGit: (...args: string[]) => Promise<string | null>,
): Promise<40 | 64 | null> {
  const format = (await readGit("rev-parse", "--show-object-format"))?.trim();
  return format === "sha256" ? 64 : format === "sha1" ? 40 : null;
}

/** Select source authority before requiring its local tracking ref to exist. */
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
  const [remote, mergeRefs] = await settleGitReadPreparations([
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
        // Enumerate local object IDs: revision names and type filtering must not
        // hide an ambiguous prefix or interpret a receipt as a ref expression.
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
  // A named checkout with an existing untracked main is intentionally unmanaged.
  if (!currentBranch || (currentBranch !== "HEAD" && localMain)) {
    return null;
  }
  let defaultRemote: string | undefined;
  if (await readGit("remote", "get-url", "--", "origin")) {
    defaultRemote = "origin";
  } else if (!localMain) {
    // Shipped updaters support creating main from a sole custom remote with cold
    // refs. Preserve that unambiguous case, never pick the first of several remotes.
    const remotes = (await readGit("remote"))?.split("\n").filter(Boolean) ?? [];
    if (remotes.length === 1) {
      defaultRemote = remotes[0];
    }
  }
  return defaultRemote
    ? { remote: defaultRemote, mergeRef: "refs/heads/" + DEV_BRANCH, upstreamSource: "tracking" }
    : null;
}

/** Apply the selected source’s fetch mapping without changing repository configuration. */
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

// Git refs.c ref_rev_parse_rules, in fetch's find_ref_by_name_abbrev priority order.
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

/** Expand configured fetch sources to advertised names, without destination ref writes. */
export async function readGitRemoteFetchRefs(
  readGit: (...args: string[]) => Promise<string | null>,
  remote: string,
): Promise<string[] | null> {
  // NUL distinguishes an absent key from an explicitly configured empty value.
  const configured = await readGit("config", "--null", "--get-all", `remote.${remote}.fetch`);
  if (configured === null) {
    return null;
  }
  const refspecs = configured === "" ? ["HEAD"] : configured.replace(/\0$/u, "").split("\0");
  const sources = refspecs
    .filter((ref) => !ref.startsWith("^"))
    .map((ref) => ref.replace(/^\+/u, "").split(":", 1)[0]!);
  const objectIdLength = sources.some(isFullGitObjectId)
    ? await readGitObjectIdLength(readGit)
    : undefined;
  if (objectIdLength === null) {
    return null;
  }
  const refs = new Set<string>();
  // Query one configured source at a time: unrelated namespaces cannot consume the output cap,
  // and a large mapping set does not move the fetch argv limit into discovery.
  for (const source of new Set(sources)) {
    // Exact object sources have no advertised name; Git validates availability during fetch.
    if (isFullGitObjectId(source)) {
      continue;
    }
    const name = !source || source === "@" ? "HEAD" : source;
    const patterns = configured === "" || name.includes("*") ? [name] : gitRefSpellings(name);
    const advertisement = await readGit("ls-remote", "--", remote, ...patterns);
    if (advertisement === null) {
      return null;
    }
    for (const line of advertisement.split(/\r?\n/u).filter(Boolean)) {
      const [sha, ref, extra] = line.split("\t");
      if (!sha || !ref || extra !== undefined || !isFullGitObjectId(sha)) {
        return null;
      }
      if (!ref.endsWith("^{}")) {
        refs.add(ref);
      }
    }
  }
  // ls-remote globs also match ref tails. Keep the configured source's exact fetch semantics.
  if (configured === "") {
    return refs.has("HEAD") ? ["HEAD"] : [];
  }
  const excluded = refspecs.filter((ref) => ref.startsWith("^")).map((ref) => ref.slice(1));
  const selected = sources.flatMap((source) => {
    if (isFullGitObjectId(source)) {
      return source.length === objectIdLength ? [source] : [];
    }
    if (source.includes("*")) {
      return [...refs].filter((name) => matchRefspec(source, name) !== undefined);
    }
    const name = gitRefSpellings(!source || source === "@" ? "HEAD" : source).find((candidate) =>
      refs.has(candidate),
    );
    return name ? [name] : [];
  });
  return [...new Set(selected)]
    .filter((ref) => !excluded.some((pattern) => matchRefspec(pattern, ref) !== undefined))
    .toSorted();
}

/** Resolve a saved or explicitly pinned destination through Git's configured source mappings. */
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
  // Shipped hints include missing full and abbreviated cache refs. Git validates
  // its documented namespaces; only configured fetch mappings can establish ownership.
  const spellings = display.startsWith("refs/") ? [display] : gitRefSpellings(display).slice(1);
  const revisions = resolved
    ? [resolved]
    : (
        await settleGitReadPreparations(
          spellings.map((ref) => readGit("check-ref-format", "--normalize", ref)),
        )
      ).filter((ref): ref is string => Boolean(ref));
  const refspecs =
    (await readGit("config", "--get-regexp", "^remote\\..*\\.fetch$"))?.split("\n") ?? [];
  const targets = refspecs.flatMap((line) => {
    const [, remote, source, destination] =
      /^remote\.(.+)\.fetch \+?([^:]*):(.+)$/.exec(line) ?? [];
    // Git get_local_ref expands exact fetch destinations; wildcard mappings
    // instead retain their literal namespace through get_expanded_map.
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
    // Git recognizes exact object sources only in the repository’s object format.
    // They need no advertised name; fetch still verifies object availability.
    const hexLength = await readGitObjectIdLength(readGit);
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
    // Empty successful advertisement proves absence; null is a transport failure,
    // never permission to switch away from an otherwise unambiguous custom source.
    if (advertised !== null) {
      const refs = new Set(advertised.split("\n").map((line) => line.split("\t")[1]));
      unique = unique.filter((target) => {
        const source = gitRefSpellings(
          !target.mergeRef || target.mergeRef === "@" ? "HEAD" : target.mergeRef,
        ).find((ref) => refs.has(ref));
        // Keep the original source spelling for fetch: +main:dest is not +refs/heads/main:dest.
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
  // Git accepts relative local remotes that hosted-git-info treats as npm shorthands.
  const repository =
    remoteUrl && /^(?:(?:https?|ssh|git):\/\/|git@github\.com:)/u.test(remoteUrl)
      ? hostedGitInfo.fromUrl(remoteUrl)
      : undefined;
  // Never expose remote credentials or local paths in update announcements.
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
  ).catch(() => null);
  if (!result || result.code !== 0 || result.termination !== "exit") {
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
