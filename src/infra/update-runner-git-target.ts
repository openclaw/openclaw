import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { ignoreMissingPath } from "./errno.js";
import {
  executeGitCommand,
  gitNullConfigPath,
  normalizeGitPathForFilesystem,
  quoteGitConfig,
} from "./git-exec.js";
import { compareSemverStrings } from "./npm-registry-spec.js";
import {
  DEV_BRANCH,
  isBetaTag,
  isStableTag,
  selectNpmChannelVersion,
  type UpdateChannel,
} from "./update-channels.js";
import { isFullGitObjectId, type DevUpdateTarget } from "./update-dev-target.js";
import {
  readGitRefFetchTarget,
  readGitUpdateFetchTarget,
  type GitFetchTarget,
} from "./update-git-metadata.js";
import { cleanupUpdateTemporaryDirectory } from "./update-maintenance.js";
import { isFailedUpdateStep } from "./update-run-step.js";
import { runStep } from "./update-runner-command.js";
import {
  createGitStepFactory,
  gitCleanCheckArgs,
  resolveGitNoLazyFetchArgs,
} from "./update-runner-git-commands.js";
import { runGitCandidatePreflight } from "./update-runner-git-preflight.js";
import { readGitTargetSchemaVersions } from "./update-runner-git-schema.js";
import { runClassifiedGitStep, runGitConfigReadStep } from "./update-runner-git-steps.js";
import type { CommandRunner, RunStepOptions, UpdateRunnerOptions } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

const UNVERIFIED_GIT_CORRUPTION =
  /(?:in the commit graph file but not in the object database|probably due to repo corruption)/iu;
const VERIFIED_GIT_CORRUPTION =
  /(?:broken link from|dangling (?:commit|tree|blob)|hash mismatch|invalid sha1 pointer|missing (?:blob|commit|tree)|object corrupt)/iu;

/** Replace Git's unverified corruption guess when promised objects may be intentionally absent. */
export async function classifyPartialCloneGitFailure(params: {
  result: Awaited<ReturnType<CommandRunner>>;
  root: string;
  runCommand: CommandRunner;
  timeoutMs: number;
}): Promise<Awaited<ReturnType<CommandRunner>>> {
  if (params.result.code === 0 || !UNVERIFIED_GIT_CORRUPTION.test(params.result.stderr)) {
    return params.result;
  }
  const withDiagnostic = (stderr: string) => ({ ...params.result, stderr });
  const promisorConfig = await params
    .runCommand(
      [
        "git",
        "-C",
        params.root,
        "config",
        "--includes",
        "--get-regexp",
        "^remote\\..*\\.promisor$",
      ],
      { cwd: params.root, timeoutMs: params.timeoutMs },
    )
    .catch(() => undefined);
  if (
    promisorConfig?.code === 0 &&
    promisorConfig.stdout.split("\n").some((line) => /\s(?:true|yes|on|1)$/iu.test(line.trim()))
  ) {
    return withDiagnostic(
      "Git could not resolve one or more promised objects in this partial clone. " +
        "This does not by itself indicate repository corruption. Bulk-fetch the missing object IDs " +
        "from the configured promisor remote, then retry the update (for example: " +
        "git rev-list --objects --missing=print --all | sed -n 's/^?//p' | " +
        'git fetch "<promisor-remote>" --stdin).',
    );
  }
  const fsck = await resolveGitNoLazyFetchArgs(params.runCommand, {
    cwd: params.root,
    timeoutMs: params.timeoutMs,
  })
    .then((noLazyFetchArgs) =>
      params.runCommand(
        [
          "git",
          ...noLazyFetchArgs,
          "-C",
          params.root,
          "fsck",
          "--connectivity-only",
          "--no-dangling",
        ],
        { cwd: params.root, timeoutMs: params.timeoutMs },
      ),
    )
    .catch(() => undefined);
  const fsckOutput = `${fsck?.stdout ?? ""}\n${fsck?.stderr ?? ""}`.trim();
  if (fsck?.code !== 0 && VERIFIED_GIT_CORRUPTION.test(fsckOutput)) {
    return withDiagnostic(`Git verified repository corruption with git fsck: ${fsckOutput}`);
  }
  return withDiagnostic(
    "Git reported an object-database inconsistency, but OpenClaw did not verify repository " +
      "corruption with git fsck. Retry the update; if it recurs, inspect the repository with " +
      "git fsck before attempting repair.",
  );
}

function gitConfigEntry(key: string, value: string): string {
  const match = /^([a-z][a-z0-9-]*)\.(?:(.*)\.)?([a-z][a-z0-9-]*)$/iu.exec(key);
  if (!match || /[\r\n]/u.test(match[2] ?? "")) {
    throw new Error("Could not preserve Git target inspection configuration");
  }
  return `[${match[1]}${match[2] === undefined ? "" : ` ${quoteGitConfig(match[2])}`}]\n\t${match[3]} = ${quoteGitConfig(value)}\n`;
}

/** Fetch and candidate selection must not update the installed repository before admission. */
export async function withGitTargetInspectionRoot<T>(
  params: {
    root: string;
    runCommand: CommandRunner;
    timeoutMs: number;
    work?: { timeoutMs?: number };
    onWarning: (step: UpdateStepResult) => void | Promise<void>;
    retainCleanup?: (cleanup: () => Promise<boolean>) => boolean;
  },
  inspect: (root: string, runCommand: CommandRunner) => Promise<T>,
): Promise<T> {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-git-admission-"));
  const inspectionRoot = path.join(temporaryRoot, "repository.git");
  const command = async (
    root: string,
    args: string[],
    allowMissing = false,
    options: Parameters<CommandRunner>[1] = { timeoutMs: params.timeoutMs },
  ) => {
    const result = await params.runCommand(["git", "-C", root, ...args], {
      cwd: root,
      terminateOnOutputLimit: true,
      ...options,
    });
    if (
      result.killed ||
      result.signal ||
      (result.termination && result.termination !== "exit") ||
      (result.code !== 0 && !(allowMissing && result.code === 1))
    ) {
      // Configuration can contain credentials; never include its output in errors.
      throw new Error(`Git target inspection ${args[0]} failed (exit ${result.code})`);
    }
    return result.stdout;
  };
  let cleanupUncertain = false;
  try {
    const head = (await command(params.root, ["rev-parse", "HEAD"])).trim();
    const headRef = (await command(params.root, ["symbolic-ref", "-q", "HEAD"], true)).trim();
    const objects = normalizeGitPathForFilesystem(
      (await command(params.root, ["rev-parse", "--git-path", "objects"])).trim(),
    );
    const shallow = normalizeGitPathForFilesystem(
      (await command(params.root, ["rev-parse", "--git-path", "shallow"])).trim(),
    );
    const refs = await command(params.root, ["for-each-ref", "--format=%(objectname) %(refname)"]);
    // Git transports shallow clones instead of sharing their object store, which
    // cannot serve absent promised objects. Snapshot refs and the shallow boundary
    // privately, then let the original remotes hydrate only this inspection repo.
    await command(params.root, ["init", "--bare", "--template=", inspectionRoot], false, {
      ...(params.work ?? { timeoutMs: params.timeoutMs }),
      env: {
        GIT_DEFAULT_HASH: head.length === 64 ? "sha256" : "sha1",
        GIT_DEFAULT_REF_FORMAT: "files",
      },
    });
    await fs.writeFile(
      path.join(inspectionRoot, "objects", "info", "alternates"),
      `${quoteGitConfig(path.resolve(params.root, objects))}\n`,
    );
    await fs
      .copyFile(path.resolve(params.root, shallow), path.join(inspectionRoot, "shallow"))
      .catch(ignoreMissingPath);
    const objectIds = new Set<string>();
    const branchObjects = new Set<string>();
    for (const ref of refs.trim().split("\n").filter(Boolean)) {
      const separator = ref.indexOf(" ");
      const oid = ref.slice(0, separator);
      objectIds.add(oid);
      if (ref.slice(separator + 1).startsWith("refs/heads/")) {
        branchObjects.add(oid);
      }
    }
    if (objectIds.size > 0) {
      const ids = [...objectIds];
      // ^{object} retains update-ref's native object parsing, including malformed
      // commits. Probe privately so promised objects cannot hydrate the source.
      const checked = await command(
        inspectionRoot,
        ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        false,
        {
          timeoutMs: params.timeoutMs,
          input: ids.map((oid) => `${oid}^{object}\n`).join(""),
        },
      );
      const checkedObjects = checked.trimEnd().split("\n");
      if (
        checkedObjects.length !== ids.length ||
        ids.some(
          (oid, index) =>
            !["commit", "tree", "blob", "tag"].some(
              (type) =>
                checkedObjects[index] === `${oid} ${type}` &&
                (!branchObjects.has(oid) || type === "commit"),
            ),
        )
      ) {
        throw new Error("Git target inspection references an invalid object");
      }
    }
    // One packed snapshot avoids a loose file and lock for every installed ref.
    // Omit peeled/sorted headers: Git owns tag peeling and reference ordering.
    await fs.writeFile(path.join(inspectionRoot, "packed-refs"), refs);
    await command(
      inspectionRoot,
      headRef ? ["symbolic-ref", "HEAD", headRef] : ["update-ref", "--no-deref", "HEAD", head],
    );
    const config = await command(
      params.root,
      [
        "config",
        "--includes",
        "--null",
        "--get-regexp",
        "^((remote|branch|url|http|credential|protocol|filter|fetch|transfer|ssh|user|author|committer|gpg)\\.|commit\\.gpgsign$|core\\.(sshcommand|gitproxy|askpass)$)",
      ],
      true,
    );
    const entries: string[] = [];
    for (const entry of config.split("\0").filter(Boolean)) {
      const separator = entry.indexOf("\n");
      const key = separator === -1 ? entry : entry.slice(0, separator);
      const value = separator === -1 ? "true" : entry.slice(separator + 1);
      entries.push(gitConfigEntry(key, value));
    }
    await fs.appendFile(path.join(inspectionRoot, "config"), entries.join(""), { mode: 0o600 });
    const runInspectionCommand: CommandRunner = (argv, options) =>
      params.runCommand(
        argv[0] === "git" && argv[1] === "-C" && argv[2] === inspectionRoot
          ? // Keep relative remote URLs rooted at the original checkout, but direct
            // all Git metadata writes to the private mirror's independent Git dir.
            [
              "git",
              "-C",
              // Publication may move a new checkout after validation. Cleanup
              // owns only the private Git dir and needs no source-relative transport.
              argv[3] === "worktree" && argv[4] === "remove" ? inspectionRoot : params.root,
              `--git-dir=${inspectionRoot}`,
              ...argv.slice(3),
            ]
          : argv,
        argv[0] === "git"
          ? {
              ...options,
              // Source-context includes and worktree settings were flattened
              // above. Do not apply globals twice or reselect includes here.
              env: {
                ...options.env,
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: gitNullConfigPath(),
                GIT_CONFIG_COUNT: "0",
              },
            }
          : options,
      );
    return await inspect(inspectionRoot, runInspectionCommand);
  } catch (error) {
    cleanupUncertain = hasCommandProcessCleanupError(error);
    throw error;
  } finally {
    // Only this invocation's private inspection repository, never the installed checkout.
    if (!cleanupUncertain) {
      const cleanup = async () => {
        let removed = true;
        await cleanupUpdateTemporaryDirectory({
          directory: temporaryRoot,
          root: params.root,
          name: "git-target-inspection-cleanup",
          onWarning: (warning) => {
            removed = false;
            return params.onWarning(warning);
          },
        });
        return removed;
      };
      if (!params.retainCleanup?.(cleanup)) {
        await cleanup();
      }
    }
  }
}

export async function prepareGitMutation(params: {
  runCommand: CommandRunner;
  root: string;
  revision: string;
  timeoutMs: number;
  beforeGitMutation: UpdateRunnerOptions["beforeGitMutation"];
}): Promise<void> {
  const target = await readGitTargetSchemaVersions(params);
  const sha = isFullGitObjectId(params.revision) ? params.revision.toLowerCase() : undefined;
  await params.beforeGitMutation({
    ...(sha ? { sha } : {}),
    ...(target.status === "ok"
      ? {
          ...(target.version ? { version: target.version } : {}),
          ...(target.schemaVersions ? { schemaVersions: target.schemaVersions } : {}),
          ...(target.databaseEngines === undefined
            ? {}
            : { databaseEngines: target.databaseEngines }),
          ...(target.postgresFamilies === undefined
            ? {}
            : { postgresFamilies: target.postgresFamilies }),
        }
      : { metadataUnreadable: target.reason }),
  });
}

export async function selectGitInspectionTarget(
  params: Parameters<typeof runGitCandidatePreflight>[0] & {
    channel: UpdateChannel;
  },
) {
  const tag =
    params.channel === "dev"
      ? undefined
      : await resolveChannelTag(
          params.runCommand,
          params.gitRoot,
          params.timeoutMs,
          params.channel,
        );
  if (params.channel !== "dev" && !tag) {
    return { status: "error" as const, reason: "no-release-tag" };
  }
  return runGitCandidatePreflight({ ...params, targetRevision: tag ?? undefined });
}

export async function readBranchName(
  runCommand: CommandRunner,
  root: string,
  timeoutMs: number,
): Promise<string | null> {
  const result = await runCommand(["git", "-C", root, "rev-parse", "--abbrev-ref", "HEAD"], {
    timeoutMs,
  }).catch(() => null);
  return result?.code === 0 ? result.stdout.trim() || null : null;
}

async function resolveChannelTag(
  runCommand: CommandRunner,
  root: string,
  timeoutMs: number,
  channel: Exclude<UpdateChannel, "dev">,
): Promise<string | null> {
  const result = await runCommand(["git", "-C", root, "tag", "--list", "v*", "--sort=-v:refname"], {
    timeoutMs,
  }).catch(() => null);
  const tags = result?.code === 0 ? result.stdout.split("\n") : [];
  return selectChannelTag(tags, channel);
}

export function readRemoteTagRevisions(stdout: string): Map<string, string> | null {
  const direct = new Map<string, string>();
  const peeled = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const [sha = "", ref = "", extra] = line.trim().split(/\s+/u);
    if (extra || !/^[0-9a-f]{40,64}$/iu.test(sha)) {
      if (line.trim()) {
        return null;
      }
      continue;
    }
    const match = /^refs\/tags\/(v.+?)(\^\{\})?$/u.exec(ref);
    if (!match) {
      return null;
    }
    (match[2] ? peeled : direct).set(match[1]!, sha);
  }
  return new Map([...direct, ...peeled]);
}

export async function readGitReleaseSource(
  step: ReturnType<typeof createGitStepFactory>,
  tag?: string,
) {
  const listed = await runStep(step("git-remote", "remote"));
  if (isFailedUpdateStep(listed)) {
    return null;
  }
  const tracked = await runGitConfigReadStep(
    step("git-config-update-upstream", "config", "--get", `branch.${DEV_BRANCH}.remote`),
  );
  if (isFailedUpdateStep(tracked)) {
    return null;
  }
  const remotes = normalizeStringEntries((listed.stdoutTail ?? "").split("\n"));
  const preferred = tracked.stdoutTail?.trim();
  const remote =
    preferred && remotes.includes(preferred)
      ? preferred
      : remotes.includes("origin")
        ? "origin"
        : remotes.length === 1
          ? remotes[0]
          : undefined;
  if (!tag || !remote) {
    return { remotes, remote };
  }
  const ref = `refs/tags/${tag}`;
  const advertised = await runStep(
    step(
      "git-resolve-target",
      "ls-remote",
      "--exit-code",
      "--tags",
      "--",
      remote,
      ref,
      `${ref}^{}`,
    ),
  );
  const revision = readRemoteTagRevisions(advertised.stdoutTail ?? "")?.get(tag);
  return !isFailedUpdateStep(advertised) && revision ? { remotes, remote, revision } : null;
}

export async function fetchGitUpdateTarget(params: {
  root: string;
  channel: UpdateChannel;
  releaseTag?: string;
  devTarget?: DevUpdateTarget;
  name: string;
  step: (name: string, argv: string[], cwd: string) => RunStepOptions;
  workStep: (name: string, argv: string[], cwd: string) => RunStepOptions;
  steps: UpdateStepResult[];
}): Promise<{
  ok: boolean;
  refreshedRemotes: string[];
  releaseRemote?: string;
  releaseRevision?: string;
  reason?: "tracked-upstream-invalid";
  devSource?: GitFetchTarget & { revision?: string };
}> {
  const { root, channel, devTarget, name, step: targetStep, workStep, steps } = params;
  const step = createGitStepFactory(root, targetStep);
  const work = createGitStepFactory(root, workStep);
  const refreshedRemotes: string[] = [];
  let devSource: (GitFetchTarget & { revision?: string }) | null = null;
  const result = (ok: boolean) => ({ ok, refreshedRemotes, ...(devSource ? { devSource } : {}) });
  let missingPin: { sha: string; probe: () => RunStepOptions } | undefined;
  if (channel === "dev" && devTarget?.mode === "detached" && isFullGitObjectId(devTarget.ref)) {
    // A pinned commit needs no remote freshness. Avoid promised-object hydration
    // when Git supports it; candidate/transfer owners still verify its contents.
    const probe = step("git-resolve-target");
    const noLazyFetchArgs = await resolveGitNoLazyFetchArgs(probe.runCommand, {
      cwd: root,
      timeoutMs: probe.timeoutMs,
      env: probe.env,
    });
    const options = () =>
      step(
        "git-resolve-target",
        ...noLazyFetchArgs,
        "cat-file",
        "--batch-check=%(objectname) %(objecttype)",
      );
    const cachedTarget = await runClassifiedGitStep(
      { ...options(), input: `${devTarget.ref}\n` },
      (cached) => {
        const interrupted =
          cached.termination === "signal" || cached.exitCode === 130 || cached.exitCode === 143;
        const available =
          !isFailedUpdateStep(cached) &&
          !cached.signal &&
          !interrupted &&
          cached.stdoutTail?.trim() === `${devTarget.ref.toLowerCase()} commit`;
        if (!interrupted && isFailedUpdateStep(cached)) {
          cached.advisory = {
            kind: "recoverable-maintenance",
            message: `Could not inspect the cached target; continuing remote discovery. ${cached.stderrTail ?? ""}`,
          };
        } else if (cached.stdoutTail?.trim() === `${devTarget.ref} missing`) {
          missingPin = { sha: devTarget.ref.toLowerCase(), probe: options };
        }
        return { interrupted, available };
      },
    );
    if (cachedTarget.interrupted || cachedTarget.available) {
      return result(cachedTarget.available);
    }
  }
  const source = await readGitReleaseSource(step, params.releaseTag);
  if (!source) {
    return result(false);
  }
  const { remotes, remote: tagRemote } = source;
  const targetRef = devTarget?.mode === "tracked" ? devTarget.upstreamRef : devTarget?.ref;
  const remoteRef =
    devTarget?.mode === "tracked" ||
    targetRef?.startsWith("refs/remotes/") ||
    targetRef?.startsWith("origin/")
      ? targetRef?.replace(/^refs\/remotes\//u, "")
      : undefined;
  const targetRemote = remoteRef
    ? remotes
        .toSorted((left, right) => right.length - left.length)
        .find((candidate) => remoteRef.startsWith(`${candidate}/`))
    : undefined;
  const readGit = async (...args: string[]) => {
    const options = step("git-config-update-upstream", ...args);
    const probe = await (args[0] === "config" ? runGitConfigReadStep(options) : runStep(options));
    return !isFailedUpdateStep(probe) ? (probe.stdoutTail?.trim() ?? "") : null;
  };
  devSource =
    channel !== "dev" || devTarget?.mode === "detached"
      ? null
      : devTarget?.mode === "tracked"
        ? await readGitRefFetchTarget(readGit, devTarget.upstreamRef, true)
        : await readGitUpdateFetchTarget(readGit, DEV_BRANCH, true);
  // Implicit Dev updates use the same live source as discovery. Only an explicit
  // detached target may search for its requested object on other remotes.
  const authority =
    devTarget?.mode === "detached"
      ? (targetRemote ?? (targetRef?.startsWith("refs/heads/") ? "origin" : undefined))
      : devSource?.remote;
  if (channel === "dev" && devTarget?.mode !== "detached" && !devSource) {
    return devTarget ? { ...result(false), reason: "tracked-upstream-invalid" } : result(true);
  }
  const fetchRemotes =
    channel !== "dev"
      ? []
      : authority
        ? [authority]
        : remoteRef || targetRef?.startsWith("refs/tags/")
          ? []
          : targetRef && !isFullGitObjectId(targetRef)
            ? remotes.filter((candidate) => candidate === "origin")
            : remotes;
  const fetchConfigKey = `remote.${devSource?.remote}.fetch`;
  const exclusions = devSource
    ? await runGitConfigReadStep(
        step("git-config-update-upstream", "config", "--get-all", fetchConfigKey),
      )
    : undefined;
  if (exclusions && isFailedUpdateStep(exclusions)) {
    return result(false);
  }
  const negatives = (exclusions?.stdoutTail ?? "").split("\n").filter((ref) => ref.startsWith("^"));
  const fetchFrom = (fetchRemote: string, sha?: string) => {
    const options = work(
      authority ? name : `${name}:${fetchRemote}`,
      "fetch",
      fetchRemote,
      devSource || sha ? "--no-prune" : "--prune",
      "--no-tags",
      "--no-prune-tags",
      ...(devSource ? ["--no-recurse-submodules", "--", devSource.mergeRef, ...negatives] : []),
      ...(sha ? ["--depth=1", "--no-write-fetch-head", "--no-recurse-submodules", "--", sha] : []),
    );
    return runClassifiedGitStep(options, (fetch) => {
      const interrupted =
        fetch.termination === "signal" || fetch.exitCode === 130 || fetch.exitCode === 143;
      const fetchedSuccessfully = fetch.exitCode === 0 && !isFailedUpdateStep(fetch);
      if (fetchedSuccessfully && !interrupted) {
        if (!sha) {
          refreshedRemotes.push(fetchRemote);
        }
        if (authority && remotes.some((candidate) => candidate !== authority)) {
          fetch.warnings = [
            `Fetched only the update remote ${authority}; unrelated remotes were left untouched.`,
          ];
        }
      } else if (!authority && !interrupted) {
        fetch.advisory = {
          kind: "recoverable-maintenance",
          message: `Could not refresh optional target remote ${fetchRemote}; continuing target resolution. ${fetch.stderrTail ?? ""}`,
        };
      }
      return { interrupted, fetchedSuccessfully };
    });
  };
  const remoteNames = fetchRemotes.filter((remote) => remote !== ".");
  for (const remote of remoteNames) {
    const fetchOutcome = await fetchFrom(remote);
    if (fetchOutcome.interrupted || (!fetchOutcome.fetchedSuccessfully && authority)) {
      return result(false);
    }
  }
  const shallow = missingPin && (await readGit("rev-parse", "--is-shallow-repository"));
  if (shallow === null) {
    return result(false);
  }
  if (missingPin && shallow === "true") {
    const refreshed = await runStep({ ...missingPin.probe(), input: `${missingPin.sha}\n` });
    if (isFailedUpdateStep(refreshed)) {
      return result(false);
    }
    if (refreshed.stdoutTail?.trim() === `${missingPin.sha} missing`) {
      for (const remote of remoteNames) {
        const pinned = await fetchFrom(remote, missingPin.sha);
        if (pinned.interrupted || pinned.fetchedSuccessfully) {
          return result(!pinned.interrupted);
        }
      }
    }
  }
  if (channel === "dev") {
    // FETCH_HEAD proves freshness; an excluded source can otherwise look current.
    if (devSource && devSource.remote !== ".") {
      const fetched = await runStep(
        step("git-resolve-target", "rev-parse", "--verify", "FETCH_HEAD^{commit}"),
      );
      const revision = fetched.stdoutTail?.trim();
      if (isFailedUpdateStep(fetched) || !revision) {
        return result(false);
      }
      // An explicit source fetch need not have a configured remote-tracking mapping.
      devSource.revision = revision;
    }
    return result(true);
  }
  if (!tagRemote) {
    steps.push({
      name: "git-release-remote",
      command: "git remote",
      cwd: root,
      durationMs: 0,
      exitCode: 1,
      stderrTail:
        "Cannot determine the release remote. Set branch.main.remote to the remote that publishes releases.",
    });
    return result(false);
  }
  let tagArgs = [tagRemote, "+refs/tags/*:refs/tags/*"];
  if (params.releaseTag) {
    const ref = `refs/tags/${params.releaseTag}`;
    const localTag = await readGit("tag", "--list", params.releaseTag);
    if (localTag === null) {
      return result(false);
    }
    tagArgs = [
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--refmap=",
      ...(localTag ? [] : ["--update-shallow"]),
      "--",
      tagRemote,
      localTag ? ref : `${ref}:${ref}`,
    ];
  }
  const tags = await runStep(
    work("git-fetch-tags", "fetch", "--no-tags", "--no-prune", "--no-prune-tags", ...tagArgs),
  );
  return {
    ...result(tags.exitCode === 0 && !isFailedUpdateStep(tags)),
    releaseRemote: tagRemote,
    releaseRevision: source.revision,
  };
}

type PreferredGitChannelTarget = {
  channel: "stable" | "beta";
  tag: string;
  sha: string;
};

/** Observe the preferred release without entering candidate admission or changing installed refs. */
export async function readPreferredGitChannelTarget(params: {
  root: string;
  channel: PreferredGitChannelTarget["channel"];
  sha: string;
  timeoutMs: number;
}): Promise<PreferredGitChannelTarget | undefined> {
  const runGit: CommandRunner = async (argv, options) => {
    const root = argv[2];
    if (argv[0] !== "git" || argv[1] !== "-C" || !root) {
      throw new Error("Expected a Git target inspection command");
    }
    const result = await executeGitCommand(root, argv.slice(3), {
      ...options,
      killProcessTree: true,
      terminateOnOutputLimit: true,
    });
    if (
      result.killed ||
      result.signal ||
      result.outputLimitExceeded ||
      (result.termination && result.termination !== "exit")
    ) {
      throw new Error("Git target observation did not complete");
    }
    return result;
  };
  let cleanupFailed = false;
  const target = await withGitTargetInspectionRoot(
    {
      ...params,
      runCommand: runGit,
      onWarning: () => {
        cleanupFailed = true;
      },
    },
    async (root, runCommand) => {
      const step = (name: string, argv: string[], cwd: string): RunStepOptions => ({
        name,
        argv,
        cwd,
        runCommand,
        timeoutMs: params.timeoutMs,
        stepIndex: 0,
        totalSteps: 0,
      });
      const fetched = await fetchGitUpdateTarget({
        root,
        channel: params.channel,
        name: "git-status-target-fetch",
        step,
        workStep: step,
        steps: [],
      });
      if (!fetched.ok || !fetched.releaseRemote) {
        return undefined;
      }
      const tag = await resolveChannelTag(runCommand, root, params.timeoutMs, params.channel);
      if (!tag) {
        return undefined;
      }
      const ref = `refs/tags/${tag}`;
      const resolved = await runCommand(
        ["git", "-C", root, "rev-parse", "--verify", `${ref}^{commit}`],
        {
          timeoutMs: params.timeoutMs,
        },
      );
      const sha = resolved.code === 0 ? resolved.stdout.trim() : "";
      if (!isFullGitObjectId(sha)) {
        return undefined;
      }
      // Fetch preserves operator-only tags. A selected cached tag is not a fresh remote fact.
      const advertised = await runCommand(
        ["git", "-C", root, "ls-remote", "--tags", "--", fetched.releaseRemote, ref, `${ref}^{}`],
        { timeoutMs: params.timeoutMs },
      );
      if (advertised.code !== 0) {
        return undefined;
      }
      return readRemoteTagRevisions(advertised.stdout)?.get(tag) === sha
        ? { channel: params.channel, tag, sha }
        : undefined;
    },
  );
  if (!target || cleanupFailed) {
    return undefined;
  }
  const [head, dirty] = await Promise.all([
    runGit(["git", "-C", params.root, "rev-parse", "HEAD"], { timeoutMs: params.timeoutMs }).catch(
      () => null,
    ),
    runGit(gitCleanCheckArgs(params.root), { timeoutMs: params.timeoutMs }).catch(() => null),
  ]);
  return head?.code === 0 &&
    head.stdout.trim() === params.sha &&
    dirty?.code === 0 &&
    !dirty.stdout.trim()
    ? target
    : undefined;
}

export function selectChannelTag(
  tags: readonly string[],
  channel: Exclude<UpdateChannel, "dev">,
): string | null {
  const orderedTags = normalizeStringEntries(tags).toSorted((left, right) => {
    const comparison = compareSemverStrings(left, right);
    return comparison == null ? right.localeCompare(left) : -comparison;
  });
  if (channel === "beta") {
    return selectNpmChannelVersion(
      { version: orderedTags.find(isBetaTag) ?? null },
      { version: orderedTags.find(isStableTag) ?? null },
    ).version;
  }
  return orderedTags.find(isStableTag) ?? null;
}
