import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
} from "../process/exec-result.js";
import { filterOwnedForwardingMarker } from "../update/forwarding-marker.js";
import { isAbortError } from "./abort-signal.js";
import { ignoreMissingPath } from "./errno.js";
import {
  executeGitCommand,
  gitNullConfigPath,
  normalizeGitPathForFilesystem,
  quoteGitConfig,
} from "./git-exec.js";
import { compareSemverStrings, isExactSemverVersion } from "./npm-registry-spec.js";
import { normalizeLegacyDotBetaVersion } from "./semver.js";
import { DEV_BRANCH, isBetaTag, isStableTag, type UpdateChannel } from "./update-channels.js";
import { isFullGitObjectId, type DevUpdateTarget } from "./update-dev-target.js";
import {
  assertCompleteGitCommand,
  settleGitReadPreparations,
  isUnsetGitConfigRead,
  readGitRefFetchTarget,
  readGitRemoteFetchRefs,
  readGitUpdateFetchTarget,
  resolveGitReleaseCheckout,
  type GitFetchTarget,
} from "./update-git-metadata.js";
import { cleanupUpdateTemporaryDirectory } from "./update-maintenance.js";
import { UpdatePreMutationError } from "./update-pre-mutation-error.js";
import { isFailedUpdateStep } from "./update-run-step.js";
import { DEFAULT_UPDATE_STEP_TIMEOUT_MS } from "./update-run-timeouts.js";
import { runStep } from "./update-runner-command.js";
import {
  createGitStepFactory,
  gitCleanCheckArgs,
  resolveGitNoLazyFetchArgs,
} from "./update-runner-git-commands.js";
import { runGitCandidatePreflight } from "./update-runner-git-preflight.js";
import { readGitTargetSchemaVersions } from "./update-runner-git-schema.js";
import { runClassifiedGitStep, runGitMetadataStep } from "./update-runner-git-steps.js";
import type { CommandRunner, RunStepOptions, UpdateRunnerOptions } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

const RELEASE_FETCH_ARGS = ["fetch", "--no-tags", "--no-prune", "--no-prune-tags"] as const;
const EXPLICIT_FETCH_ARGS = [
  "--no-write-fetch-head",
  "--no-recurse-submodules",
  "--refmap=",
  "--",
] as const;
const RELEASE_REMOTE_UNAVAILABLE =
  "Cannot determine the release remote. Set branch.main.remote to the remote that publishes releases.";
const NON_COMMIT_TARGET =
  "The selected Git target does not point to a commit. Check the release tag or select a known commit with openclaw update --sha.";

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
    assertCompleteGitCommand(result);
    if (
      result.code !== 0 &&
      !(allowMissing && (args[0] === "config" ? isUnsetGitConfigRead(result) : result.code === 1))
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
    releaseRemote?: string;
  },
) {
  const target =
    (params.channel === "stable" || params.channel === "beta") && params.releaseRemote
      ? await readGitRemoteChannelTarget({
          root: params.gitRoot,
          remote: params.releaseRemote,
          channel: params.channel,
          runCommand: params.runCommand,
          timeoutMs: params.timeoutMs,
        })
      : undefined;
  if (params.channel !== "dev" && !target) {
    return { status: "error" as const, reason: "no-release-tag" };
  }
  if (target) {
    await assertGitRemoteTargetSnapshot({ ...params, root: params.gitRoot }, target);
  }
  return runGitCandidatePreflight({ ...params, targetRevision: target?.sha });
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

export function readRemoteTagRevisions(
  stdout: string,
): Map<string, { objectId: string; sha: string }> | null {
  const direct = new Map<string, string>();
  const peeled = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line) {
      continue;
    }
    // Git uses tabs between fields; Unicode spaces can belong to a tag name.
    const [sha = "", ref = "", extra] = line.split("\t");
    if (extra !== undefined || !isFullGitObjectId(sha)) {
      return null;
    }
    const match = /^refs\/tags\/(.+?)(\^\{\})?$/su.exec(ref);
    if (!match) {
      return null;
    }
    // ls-remote also matches ref tails, so a release query can include unrelated tags.
    if (!match[1]!.startsWith("v")) {
      continue;
    }
    const revisions = match[2] ? peeled : direct;
    if (revisions.has(match[1]!)) {
      return null;
    }
    revisions.set(match[1]!, sha);
  }
  if ([...peeled.keys()].some((tag) => !direct.has(tag))) {
    return null;
  }
  return new Map(
    [...direct].map(([tag, objectId]) => [tag, { objectId, sha: peeled.get(tag) ?? objectId }]),
  );
}

export async function readGitReleaseSource(params: {
  root: string;
  channel: UpdateChannel;
  tag?: string;
  sourceFallback?: string;
  step: ReturnType<typeof createGitStepFactory>;
}) {
  const probe = params.step("git-release-root");
  // Release authority belongs to the common checkout; development keeps its invoking branch.
  const root =
    params.tag || params.channel === "stable" || params.channel === "beta"
      ? await resolveGitReleaseCheckout(
          params.root,
          params.sourceFallback ?? params.root,
          probe.timeoutMs ?? DEFAULT_UPDATE_STEP_TIMEOUT_MS,
          probe.runCommand,
        )
      : params.root;
  const step: typeof params.step = (name, ...args) => ({
    ...params.step(name, ...args),
    argv: ["git", "-C", root, ...args],
    cwd: root,
  });
  const { tag } = params;
  const remotes = await runGitMetadataStep(step("git-remote", "remote"), (result, stdout) =>
    isFailedUpdateStep(result) ? null : normalizeStringEntries(stdout.split("\n")),
  );
  if (!remotes) {
    return null;
  }
  const preferred = await runGitMetadataStep(
    step("git-config-update-upstream", "config", "--get", `branch.${DEV_BRANCH}.remote`),
    (inspection, stdout) => (isFailedUpdateStep(inspection) ? null : stdout.trim()),
  );
  if (preferred === null) {
    return null;
  }
  const remote =
    preferred && remotes.includes(preferred)
      ? preferred
      : remotes.includes("origin")
        ? "origin"
        : remotes.length === 1
          ? remotes[0]
          : undefined;
  if (!tag || !remote) {
    return { root, remotes, remote };
  }
  const ref = `refs/tags/${tag}`;
  const revision = await runGitMetadataStep(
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
    (result, stdout) =>
      isFailedUpdateStep(result) ? undefined : readRemoteTagRevisions(stdout)?.get(tag)?.sha,
  );
  return revision ? { root, remotes, remote, revision } : null;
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
  releaseRoot?: string;
  reason?: "tracked-upstream-invalid";
  devSource?: GitFetchTarget & { revision?: string };
}> {
  const { channel, devTarget, name, step: targetStep, workStep, steps } = params;
  let root = params.root;
  let step = createGitStepFactory(root, targetStep);
  const refreshedRemotes: string[] = [];
  let devSource: (GitFetchTarget & { revision?: string }) | null = null;
  const result = (ok: boolean) => ({ ok, refreshedRemotes, ...(devSource ? { devSource } : {}) });
  if (channel === "dev" && devTarget?.mode === "detached" && isFullGitObjectId(devTarget.ref)) {
    // A pinned commit needs no remote freshness. Avoid promised-object hydration
    // when Git supports it; candidate/transfer owners still verify its contents.
    const probe = step("git-resolve-target");
    const noLazyFetchArgs = await resolveGitNoLazyFetchArgs(probe.runCommand, {
      cwd: root,
      timeoutMs: probe.timeoutMs,
      env: probe.env,
    });
    const inspectTarget = () => {
      const options = step(
        "git-resolve-target",
        ...noLazyFetchArgs,
        "cat-file",
        "--batch-check=%(objectname) %(objecttype)",
      );
      return runGitMetadataStep(
        { ...options, input: `${devTarget.ref}^{}\n` },
        (cached, stdout) => {
          const object = /^((?:[0-9a-f]{40}|[0-9a-f]{64})) (commit|tree|blob|tag)$/u.exec(
            stdout.trim(),
          );
          if (!isFailedUpdateStep(cached) && object?.[2] === "commit") {
            return { interrupted: false, available: true };
          }
          if (!isFailedUpdateStep(cached) && stdout.trim() === `${devTarget.ref}^{} missing`) {
            return { interrupted: false, available: false };
          }
          throw new UpdatePreMutationError(
            "git-target-lookup-failed",
            !isFailedUpdateStep(cached) && object
              ? NON_COMMIT_TARGET
              : "Git could not inspect the cached commit. Check repository access and retry the update.",
          );
        },
      );
    };
    const cachedTarget = await inspectTarget();
    if (cachedTarget.available) {
      return result(true);
    }
    const shallow = await runGitMetadataStep(
      step("git-resolve-target", "rev-parse", "--is-shallow-repository"),
      (inspection, stdout) => {
        const value = stdout.trim();
        if (isFailedUpdateStep(inspection) || (value !== "true" && value !== "false")) {
          throw new UpdatePreMutationError(
            "git-target-lookup-failed",
            "Git could not inspect the checkout's shallow boundary. Check repository access and retry the update.",
          );
        }
        return value === "true";
      },
    );
    const source = await readGitReleaseSource({ root, channel: "stable", step });
    const remotes = source
      ? [
          ...(source.remote ? [source.remote] : []),
          ...source.remotes.filter((remote) => remote !== source.remote),
        ]
      : [];
    const fetchRefs = async (remote: string, refs: string[], depthOne = false) => {
      const transferred = await runClassifiedGitStep(
        {
          ...createGitStepFactory(source!.root, workStep)(
            name,
            ...RELEASE_FETCH_ARGS,
            ...(depthOne ? ["--depth=1"] : []),
            "--stdin",
            ...EXPLICIT_FETCH_ARGS,
            remote,
          ),
          // Configured advertisements can exceed argv limits; Git accepts exact refs per line.
          input: `${refs.join("\n")}\n`,
        },
        (fetch) => {
          const interrupted =
            fetch.termination === "signal" || fetch.exitCode === 130 || fetch.exitCode === 143;
          const available = fetch.exitCode === 0 && !isFailedUpdateStep(fetch);
          if (!available && !interrupted) {
            fetch.advisory = {
              kind: "recoverable-maintenance",
              message:
                "The selected commit could not be fetched directly; checking configured advertised sources and remaining remotes.",
            };
          }
          return { interrupted, available };
        },
      );
      return transferred.interrupted || !transferred.available ? transferred : inspectTarget();
    };
    const fetchAdvertised = async (remote: string) => {
      let interrupted = false;
      const advertised = await readGitRemoteFetchRefs(async (...args) => {
        const options = createGitStepFactory(source!.root, workStep)("git-resolve-target", ...args);
        return runGitMetadataStep(options, (inspection, stdout) => {
          interrupted ||=
            inspection.termination === "signal" ||
            inspection.exitCode === 130 ||
            inspection.exitCode === 143;
          if (isFailedUpdateStep(inspection)) {
            if (!interrupted) {
              inspection.advisory = {
                kind: "recoverable-maintenance",
                message: "Could not inspect configured fetch sources on this remote.",
              };
            }
            return null;
          }
          return stdout;
        });
      }, remote);
      if (interrupted || !advertised?.length) {
        return { interrupted, available: false };
      }
      return fetchRefs(remote, advertised);
    };
    // Preserve connectivity for newer pins before deepening a missing older pin.
    // All transfers still avoid installed refs and FETCH_HEAD.
    if (shallow) {
      for (const remote of remotes) {
        const fetched = await fetchAdvertised(remote);
        if (fetched.interrupted) {
          return result(false);
        }
        if (fetched.available) {
          return { ...result(true), releaseRoot: source!.root };
        }
      }
    }
    for (const remote of remotes) {
      let fetched = await fetchRefs(remote, [devTarget.ref], shallow);
      if (fetched.interrupted) {
        return result(false);
      }
      if (fetched.available) {
        return { ...result(true), releaseRoot: source!.root };
      }
      if (!shallow) {
        fetched = await fetchAdvertised(remote);
        if (fetched.interrupted) {
          return result(false);
        }
        if (fetched.available) {
          return { ...result(true), releaseRoot: source!.root };
        }
      }
    }
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "The selected commit is unavailable from the configured remotes. Check remote access or fetch the commit from its intended source, then retry openclaw update --sha.",
    );
  }
  const source = await readGitReleaseSource({ root, channel, step, tag: params.releaseTag });
  if (!source) {
    return result(false);
  }
  root = source.root;
  step = createGitStepFactory(root, targetStep);
  const work = createGitStepFactory(root, workStep);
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
    return runGitMetadataStep(options, (probe, stdout) =>
      !isFailedUpdateStep(probe) ? stdout.trim() : null,
    );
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
  const negatives = devSource
    ? await runGitMetadataStep(
        step("git-config-update-upstream", "config", "--get-all", fetchConfigKey),
        (inspection, stdout) =>
          isFailedUpdateStep(inspection)
            ? null
            : stdout.split("\n").filter((ref) => ref.startsWith("^")),
      )
    : [];
  if (!negatives) {
    return result(false);
  }
  for (const fetchRemote of fetchRemotes) {
    if (fetchRemote === ".") {
      continue;
    }
    const options = work(
      authority ? name : `${name}:${fetchRemote}`,
      "fetch",
      fetchRemote,
      devSource ? "--no-prune" : "--prune",
      "--no-tags",
      "--no-prune-tags",
      // Keep configured refs literal; an option-shaped source could fetch all branches.
      ...(devSource ? ["--no-recurse-submodules", "--", devSource.mergeRef, ...negatives] : []),
    );
    const fetchOutcome = await runClassifiedGitStep(options, (fetch) => {
      const interrupted =
        fetch.termination === "signal" || fetch.exitCode === 130 || fetch.exitCode === 143;
      const fetchedSuccessfully = fetch.exitCode === 0 && !isFailedUpdateStep(fetch);
      if (fetchedSuccessfully && !interrupted) {
        refreshedRemotes.push(fetchRemote);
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
    if (fetchOutcome.interrupted || (!fetchOutcome.fetchedSuccessfully && authority)) {
      return result(false);
    }
  }
  if (channel === "dev") {
    // FETCH_HEAD proves freshness; an excluded source can otherwise look current.
    if (devSource && devSource.remote !== ".") {
      const revision = await runGitMetadataStep(
        step("git-resolve-target", "rev-parse", "--verify", "FETCH_HEAD^{commit}"),
        (inspection, stdout) => (isFailedUpdateStep(inspection) ? null : stdout.trim()),
      );
      if (!revision) {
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
      stderrTail: RELEASE_REMOTE_UNAVAILABLE,
    });
    return result(false);
  }
  // Only the release authority may replace shared tag refs. Disable pruning
  // even when Git config enables it, so operator-only tags survive.
  let tagArgs = [tagRemote, "+refs/tags/*:refs/tags/*"];
  if (params.releaseTag) {
    const ref = `refs/tags/${params.releaseTag}`;
    const localTag = await readGit("tag", "--list", params.releaseTag);
    if (localTag === null) {
      return result(false);
    }
    // An absent explicit tag must remain identifiable as a release after pinning it.
    tagArgs = [
      ...(localTag ? [] : ["--update-shallow"]),
      ...EXPLICIT_FETCH_ARGS,
      tagRemote,
      localTag ? ref : `${ref}:${ref}`,
    ];
  }
  const tags = await runStep(work("git-fetch-tags", ...RELEASE_FETCH_ARGS, ...tagArgs));
  return {
    ...result(tags.exitCode === 0 && !isFailedUpdateStep(tags)),
    releaseRemote: tagRemote,
    releaseRevision: source.revision,
    releaseRoot: root,
  };
}

type PreferredGitChannelTarget = {
  channel: "stable" | "beta";
  tag: string;
  sha: string;
};

export type GitTagUpdate = { ref: string; before?: string; after: string };

/** Read complete direct tag objects; peeled commits cannot preserve annotated tags. */
export async function readGitTagSnapshot(params: {
  root: string;
  runCommand: CommandRunner;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<Map<string, string>> {
  params.signal?.throwIfAborted();
  const result = await params.runCommand(
    ["git", "-C", params.root, "for-each-ref", "--format=%(objectname)%00%(refname)", "refs/tags"],
    {
      cwd: params.root,
      timeoutMs: params.timeoutMs,
      terminateOnOutputLimit: true,
      ...(params.signal ? { signal: params.signal } : {}),
    },
  );
  params.signal?.throwIfAborted();
  assertCompleteGitCommand(result);
  const refs = new Map<string, string>();
  const invalid = () =>
    new UpdatePreMutationError(
      "git-target-lookup-failed",
      "Git could not capture complete release tags. Check repository access and retry the update.",
    );
  if (result.code !== 0 || result.stderr) {
    throw invalid();
  }
  for (const line of result.stdout.split("\n")) {
    if (!line) {
      continue;
    }
    const [oid, ref, extra] = line.split("\0");
    if (
      !oid ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid) ||
      !ref ||
      !ref.startsWith("refs/tags/") ||
      ref.length === "refs/tags/".length ||
      Array.from(ref).some(
        (character) => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f,
      ) ||
      extra !== undefined ||
      refs.has(ref)
    ) {
      throw invalid();
    }
    refs.set(ref, oid);
  }
  if (new Set([...refs.values()].map((oid) => oid.length)).size > 1) {
    throw invalid();
  }
  return refs;
}

/** Publish only the accepted snapshot; a concurrent tag writer aborts the whole transaction. */
export async function publishGitTagUpdates(params: {
  root: string;
  updates: readonly GitTagUpdate[];
  runCommand: CommandRunner;
  timeoutMs: number;
}): Promise<void> {
  if (!params.updates.length) {
    return;
  }
  const input =
    "start\0" +
    params.updates
      .map(({ ref, before, after }) =>
        before === after
          ? `verify ${ref}\0${before}\0`
          : before
            ? `update ${ref}\0${after}\0${before}\0`
            : `create ${ref}\0${after}\0`,
      )
      .join("") +
    "prepare\0commit\0";
  const result = await params.runCommand(
    ["git", "-C", params.root, "update-ref", "--no-deref", "--stdin", "-z"],
    { cwd: params.root, timeoutMs: params.timeoutMs, input, terminateOnOutputLimit: true },
  );
  assertCompleteGitCommand(result);
  if (result.code !== 0) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "Release tags could not be refreshed; another Git operation may have changed them. The accepted release remains available.",
    );
  }
}

/** Selection and preview share the same rule; explicit pins keep their existing behavior. */
export function getImplicitGitDowngrade(params: {
  channel: UpdateChannel;
  explicit: boolean;
  currentVersion?: string | null;
  selectedVersion?: string;
  target: { version: string; sha: string };
}): UpdatePreMutationError | undefined {
  if (params.explicit || (params.channel !== "stable" && params.channel !== "beta")) {
    return undefined;
  }
  // Protect both observed runtime and verified selection; either may be ahead of the other.
  const downgrade = [
    { version: params.currentVersion, source: "running" },
    { version: params.selectedVersion, source: "selected release" },
  ].find(({ version }) => (compareSemverStrings(version ?? null, params.target.version) ?? 0) > 0);
  if (!downgrade) {
    return undefined;
  }
  const nextAction =
    params.target.sha.length === 40
      ? `To select it explicitly, run: openclaw update --sha ${params.target.sha}`
      : "This build supports explicit pins only in a SHA-1 checkout. Use a SHA-1 checkout or a package installation to select an older release.";
  return new UpdatePreMutationError(
    "downgrade-confirmation-required",
    `The advertised Git release ${params.target.version} is older than the ${downgrade.source} ${downgrade.version}. Nothing was prepared. ${nextAction}`,
    { nextAction },
  );
}

function preserveGitInspectionFailure(error: unknown, signal?: AbortSignal): never {
  if (
    hasCommandProcessCleanupError(error) ||
    isAbortError(error) ||
    readCommandProcessFailure(error)?.termination === "signal"
  ) {
    throw error;
  }
  signal?.throwIfAborted();
  if (error instanceof UpdatePreMutationError) {
    throw error;
  }
  throw new UpdatePreMutationError(
    "git-target-lookup-failed",
    "Git target inspection could not be completed. Check repository access and retry the update.",
    { cause: error },
  );
}

/** Resolve pins and advertised tags to one commit identity before reading their manifests. */
export async function readGitTargetCommit(params: {
  root: string;
  sha: string;
  runCommand: CommandRunner;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<string> {
  params.signal?.throwIfAborted();
  const result = await params
    .runCommand(
      ["git", "-C", params.root, "cat-file", "--batch-check=%(objectname) %(objecttype)"],
      {
        timeoutMs: params.timeoutMs,
        terminateOnOutputLimit: true,
        input: `${params.sha}^{}\n`,
        ...(params.signal ? { signal: params.signal } : {}),
      },
    )
    .catch((error: unknown) => preserveGitInspectionFailure(error, params.signal));
  params.signal?.throwIfAborted();
  if (result) {
    assertCompleteGitCommand(result);
  }
  const object = /^((?:[0-9a-f]{40}|[0-9a-f]{64})) (commit|tree|blob|tag)\r?\n?$/u.exec(
    result?.stdout ?? "",
  );
  if (result.code === 0 && result.stdout.trim() === `${params.sha}^{} missing`) {
    throw new UpdatePreMutationError(
      "target-git-cache-stale",
      "The selected Git target could not be read from the checkout. Check Git remote access and retry openclaw update; a dry-run does not fetch missing objects.",
    );
  }
  if (result.code !== 0 || !object) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "Git could not inspect the selected commit. Check repository access and retry the update.",
    );
  }
  if (object[2] !== "commit") {
    throw new UpdatePreMutationError("git-target-lookup-failed", NON_COMMIT_TARGET);
  }
  return object[1]!;
}

/** Local tags are preserved operator state, not the release remote's advertised candidates. */
export async function readGitRemoteChannelTarget(params: {
  root: string;
  remote: string;
  channel: PreferredGitChannelTarget["channel"];
  runCommand: CommandRunner;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<(PreferredGitChannelTarget & { objectId: string }) | undefined> {
  params.signal?.throwIfAborted();
  const result = await params
    .runCommand(
      ["git", "-C", params.root, "ls-remote", "--tags", "--", params.remote, "refs/tags/v*"],
      {
        timeoutMs: params.timeoutMs,
        terminateOnOutputLimit: true,
        ...(params.signal ? { signal: params.signal } : {}),
      },
    )
    .catch((error: unknown) => preserveGitInspectionFailure(error, params.signal));
  params.signal?.throwIfAborted();
  if (result) {
    assertCompleteGitCommand(result);
  }
  const revisions = result?.code === 0 ? readRemoteTagRevisions(result.stdout) : null;
  if (!revisions) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "Git could not inspect the advertised release commits. Check access to the release remote and retry the update.",
    );
  }
  const tag = selectChannelTag([...revisions.keys()], params.channel);
  const revision = tag ? revisions.get(tag) : undefined;
  if (!tag || !revision) {
    return undefined;
  }
  return {
    channel: params.channel,
    tag,
    objectId: revision.objectId,
    sha: await readGitTargetCommit({ ...params, sha: revision.sha }),
  };
}

/** Acquisition requires the fetched ref and peel; a read-only preview needs only cached commit data. */
export async function assertGitRemoteTargetSnapshot(
  params: { root: string; runCommand: CommandRunner; timeoutMs: number; signal?: AbortSignal },
  target: PreferredGitChannelTarget & { objectId: string },
): Promise<void> {
  const snapshot = await readGitTagSnapshot(params);
  if (snapshot.get(`refs/tags/${target.tag}`) !== target.objectId) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "The advertised release tag changed during inspection. Retry the update to select a consistent release.",
    );
  }
  const sha = await readGitTargetCommit({ ...params, sha: target.objectId });
  if (sha !== target.sha) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "The advertised release tag does not match its commit. Retry the update to select a consistent release.",
    );
  }
}

/** Observe the preferred release without entering candidate admission or changing installed refs. */
export async function readPreferredGitChannelTarget(params: {
  root: string;
  sourceFallback?: string;
  channel: PreferredGitChannelTarget["channel"];
  sha: string;
  timeoutMs: number;
  currentVersion?: string | null;
  selectedVersion?: string | null;
  signal?: AbortSignal;
}): Promise<(PreferredGitChannelTarget & { eligible: boolean }) | undefined> {
  params.signal?.throwIfAborted();
  const selectedVersion = params.selectedVersion;
  if (selectedVersion === null) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "The selected release version could not be read. Repair the release selection before updating.",
    );
  }
  const runGit: CommandRunner = async (argv, options) => {
    const root = argv[2];
    if (argv[0] !== "git" || argv[1] !== "-C" || !root) {
      throw new Error("Expected a Git target inspection command");
    }
    const result = await executeGitCommand(root, argv.slice(3), {
      ...options,
      ...(params.signal ? { signal: params.signal } : {}),
      killProcessTree: true,
      terminateOnOutputLimit: true,
      env: { ...options.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    params.signal?.throwIfAborted();
    assertCompleteGitCommand(result);
    return result;
  };
  const source = await readGitReleaseSource({
    ...params,
    step: createGitStepFactory(params.root, (name, argv, cwd) => ({
      name,
      argv,
      cwd,
      runCommand: runGit,
      timeoutMs: params.timeoutMs,
      stepIndex: 0,
      totalSteps: 0,
    })),
  });
  if (source === null) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "The Git release source could not be inspected. Check repository access and retry update status.",
    );
  }
  if (!source.remote) {
    if (source.remotes.length > 1) {
      throw new UpdatePreMutationError("git-target-lookup-failed", RELEASE_REMOTE_UNAVAILABLE);
    }
    return undefined;
  }
  let cleanupFailed = false;
  const target = await withGitTargetInspectionRoot(
    {
      ...params,
      root: source.root,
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
        throw new UpdatePreMutationError(
          "git-target-lookup-failed",
          "The Git release source could not be fetched. Check repository access and retry update status.",
        );
      }
      const releaseRemote = fetched.releaseRemote;
      const candidate = await readGitRemoteChannelTarget({
        root,
        remote: releaseRemote,
        channel: params.channel,
        runCommand,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
      if (!candidate) {
        return undefined;
      }
      await assertGitRemoteTargetSnapshot({ ...params, root, runCommand }, candidate);
      // Only the root tree and package manifest may hydrate, into this private
      // repository. Other promised history stays untouched by status inspection.
      const requireObject = async (oid: string, type: "tree" | "blob") => {
        const available = await runCommand(
          ["git", "-C", root, "cat-file", "--batch-check=%(objectname) %(objecttype)"],
          { timeoutMs: params.timeoutMs, input: `${oid}\n` },
        );
        assertCompleteGitCommand(available);
        if (available.code === 0 && available.stdout.trim() === `${oid} ${type}`) {
          return;
        }
        if (available.code !== 0 || available.stdout.trim() !== `${oid} missing`) {
          throw new UpdatePreMutationError(
            "git-target-lookup-failed",
            "The advertised Git release manifest could not be inspected.",
          );
        }
        const fetchedObject = await runCommand(
          [
            "git",
            "-C",
            root,
            "-c",
            "fetch.negotiationAlgorithm=noop",
            ...RELEASE_FETCH_ARGS,
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            `--filter=${type === "tree" ? "tree:0" : "blob:none"}`,
            "--refmap=",
            "--",
            releaseRemote,
            oid,
          ],
          { timeoutMs: params.timeoutMs },
        );
        assertCompleteGitCommand(fetchedObject);
        if (fetchedObject.code !== 0) {
          throw new UpdatePreMutationError(
            "git-target-lookup-failed",
            "The advertised Git release manifest could not be fetched.",
          );
        }
      };
      const commit = await runCommand(["git", "-C", root, "cat-file", "-p", candidate.sha], {
        timeoutMs: params.timeoutMs,
      });
      assertCompleteGitCommand(commit);
      const treeOid = /^tree ([0-9a-f]+)\r?\n/u.exec(commit.stdout)?.[1];
      if (commit.code !== 0 || !treeOid || !isFullGitObjectId(treeOid)) {
        throw new UpdatePreMutationError(
          "git-target-lookup-failed",
          "The advertised Git release tree could not be located.",
        );
      }
      await requireObject(treeOid, "tree");
      const manifest = await runCommand(
        ["git", "-C", root, "rev-parse", "--verify", `${candidate.sha}:package.json`],
        { timeoutMs: params.timeoutMs },
      );
      assertCompleteGitCommand(manifest);
      const manifestOid = manifest.stdout.trim();
      if (manifest.code !== 0 || !isFullGitObjectId(manifestOid)) {
        throw new UpdatePreMutationError(
          "git-target-lookup-failed",
          "The advertised Git release manifest could not be located.",
        );
      }
      await requireObject(manifestOid, "blob");
      const metadata = await readGitTargetSchemaVersions({
        root,
        revision: candidate.sha,
        runCommand,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
      if (metadata.status !== "ok" || !metadata.version) {
        throw new UpdatePreMutationError(
          "git-target-lookup-failed",
          "The advertised Git release manifest could not be read. Retry update status before selecting this release.",
        );
      }
      return {
        ...candidate,
        eligible: !getImplicitGitDowngrade({
          channel: params.channel,
          explicit: false,
          currentVersion: params.currentVersion,
          selectedVersion,
          target: { ...candidate, version: metadata.version },
        }),
      };
    },
  );
  if (cleanupFailed) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "Git target inspection cleanup did not complete. Retry update status before selecting a release.",
    );
  }
  if (!target) {
    return undefined;
  }
  const [head, dirty] = await settleGitReadPreparations(
    [
      runGit(["git", "-C", params.root, "rev-parse", "HEAD"], {
        timeoutMs: params.timeoutMs,
      }).catch((error: unknown) => preserveGitInspectionFailure(error, params.signal)),
      runGit(gitCleanCheckArgs(params.root), { timeoutMs: params.timeoutMs }).catch(
        (error: unknown) => preserveGitInspectionFailure(error, params.signal),
      ),
    ],
    params.signal,
  );
  if (head.code !== 0 || dirty.code !== 0) {
    throw new UpdatePreMutationError(
      "git-target-lookup-failed",
      "The Git checkout could not be rechecked after release inspection. Retry update status before selecting a release.",
    );
  }
  const changes = await filterOwnedForwardingMarker(
    dirty.stdout.trim().split("\n").filter(Boolean),
    params.root,
  );
  return head.stdout.trim() === params.sha && changes.length === 0 ? target : undefined;
}

export function selectChannelTag(
  tags: readonly string[],
  channel: Exclude<UpdateChannel, "dev">,
): string | null {
  const releases = tags.filter(
    (tag) => tag === tag.trim() && isExactSemverVersion(normalizeLegacyDotBetaVersion(tag)),
  );
  const orderedTags = normalizeStringEntries(releases).toSorted((left, right) => {
    const comparison = compareSemverStrings(left, right);
    return comparison == null ? right.localeCompare(left) : -comparison;
  });
  return (
    orderedTags.find((tag) => isStableTag(tag) || (channel === "beta" && isBetaTag(tag))) ?? null
  );
}
