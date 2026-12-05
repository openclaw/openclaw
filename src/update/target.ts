import path from "node:path";
import { readArchiveEntry } from "../infra/archive.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { gitCommandArgv, gitReadOnlyEnvironment } from "../infra/git-exec.js";
import { packNpmSpecToArchive, withInstallWorkspace } from "../infra/install-source-utils.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { fetchNpmTagVersion, resolveNpmChannelTag } from "../infra/update-check.js";
import {
  devTargetRaisesSchema,
  type DevUpdateTarget,
  type DevUpdateWalk,
} from "../infra/update-dev-target.js";
import {
  canResolveRegistryVersionForPackageTarget,
  resolveGlobalInstallSpec,
} from "../infra/update-global.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { isFailedUpdateStep } from "../infra/update-run-step.js";
import { resolveGitUpdateCommandEnv } from "../infra/update-runner-git-commands.js";
import { selectGitCandidate } from "../infra/update-runner-git-preflight.js";
import { readGitTargetSchemaVersions } from "../infra/update-runner-git-schema.js";
import { createGitCandidateReader } from "../infra/update-runner-git-steps.js";
import { fetchGitUpdateTarget, selectChannelTag } from "../infra/update-runner-git-target.js";
import type { RunStepOptions } from "../infra/update-runner-types.js";
import type { UpdateStepResult } from "../infra/update-step-result.js";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";

export type GitUpdateTarget = {
  kind: "git";
  checkout: string;
  sha: string;
  version?: string;
  replayedRoot?: string;
  walk?: DevUpdateWalk;
  schemaVersions?: OpenClawSchemaVersions;
  engines: { node?: string };
};

export type UpdateTarget =
  | GitUpdateTarget
  | {
      kind: "package";
      spec: string;
      version: string;
      engines?: { node?: string };
      schemaVersions?: OpenClawSchemaVersions;
      archivePath?: string;
    };

/** A replay may have the same contents as the serving build but a new commit timestamp. */
export async function gitTargetIsCurrent(
  target: GitUpdateTarget,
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

export async function devSwitchRoute(
  target: GitUpdateTarget,
  serving: { version: string; sha: string | null; schemas?: OpenClawSchemaVersions },
  timeoutMs: number,
): Promise<"requires-trial" | "prefers-trial" | "in-place"> {
  const next = target.schemaVersions;
  const before = serving.schemas;
  if (!next || !before) {
    return "in-place";
  }
  // Either database can raise its reader floor. The trial's schema preflight also checks the other one.
  if (devTargetRaisesSchema(next, before)) {
    return "requires-trial";
  }
  const order = compareSemverStrings(target.version ?? null, serving.version);
  if (order === null || order < 0 || next.state < before.state || next.agent < before.agent) {
    return "in-place";
  }
  let descendant = false;
  if (serving.sha && /^[0-9a-f]{7,64}$/iu.test(serving.sha)) {
    const args = ["merge-base", serving.sha, target.sha];
    const base = await runCommandWithTimeout(gitCommandArgv(target.checkout, args), {
      env: gitReadOnlyEnvironment(args),
      timeoutMs,
      killProcessTree: true,
    });
    if (base.code === 0) {
      const sha = base.stdout.trim();
      descendant = gitCommitPrefixesMatch(sha, serving.sha);
      if (sha === target.sha && !descendant) {
        return "in-place";
      }
    }
  }
  // Stable and main can share a version without sharing a release commit.
  return order > 0 || descendant ? "prefers-trial" : "in-place";
}

/** The check command and launcher readiness sender were introduced together. */
export async function gitTargetSupportsReleaseUpdates(
  { checkout, sha }: Pick<GitUpdateTarget, "checkout" | "sha">,
  timeoutMs: number,
): Promise<boolean> {
  const marker = "src/update/check-release.ts";
  const deadline = Date.now() + timeoutMs;
  const git = (args: string[]) =>
    runCommandWithTimeout(["git", "-C", checkout, ...args], {
      timeoutMs: Math.max(1, deadline - Date.now()),
    }).catch(ignoreNonCleanupCommandError);
  const probe = await git(["cat-file", "-e", `${sha}:${marker}`]);
  if (probe?.termination === "exit") {
    if (probe.code === 0) {
      return true;
    }
    // A missing blob and an absent path both fail cat-file. Only an empty tree listing proves absence.
    const tree = await git(["ls-tree", "--name-only", sha, "--", marker]);
    if (tree?.termination === "exit" && tree.code === 0 && !tree.stdout) {
      return false;
    }
  }
  throw new UpdatePreMutationError(
    "git-target-lookup-failed",
    "Git could not read the selected version to check whether it supports updates. The current version is still running. Check that your checkout is complete, then retry the update.",
  );
}

/** Resolve once; preparation and engine checks consume the same pinned target. */
type ResolveTargetOptions = {
  kind: UpdateTarget["kind"];
  channel: UpdateChannel;
  checkout?: string;
  tag?: string;
  sha?: string;
  devTarget?: DevUpdateTarget;
  timeoutMs?: number;
  /** The release worktree or package archive lives here through preparation. */
  staging?: string;
  release?: {
    env: NodeJS.ProcessEnv;
    node: string;
    steps: UpdateStepResult[];
    admit: (target: GitUpdateTarget) => Promise<boolean>;
    finish: (sha: string, checkout: string, root: string, env: NodeJS.ProcessEnv) => Promise<void>;
  };
  onReplaySkipped?: (message: string) => Promise<void>;
};

export async function resolveTarget(params: ResolveTargetOptions): Promise<UpdateTarget> {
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
  const checkout = params.checkout;
  return params.release
    ? withInstallWorkspace("dev-candidate-", (state) =>
        resolveGitTarget(params, checkout, timeoutMs, state),
      )
    : resolveGitTarget(params, checkout, timeoutMs);
}

async function resolveGitTarget(
  params: ResolveTargetOptions,
  checkout: string,
  timeoutMs: number,
  state?: string,
): Promise<GitUpdateTarget> {
  const release = params.release;
  const env =
    release && state
      ? resolveGitUpdateCommandEnv({
          ...release.env,
          PATH: `${path.dirname(release.node)}${path.delimiter}${release.env.PATH ?? ""}`,
          OPENCLAW_HOME: state,
          OPENCLAW_STATE_DIR: state,
          OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
          OPENCLAW_AGENT_DIR: path.join(state, "agent"),
          OPENCLAW_UPDATE_IN_PROGRESS: "1",
          OPENCLAW_UPDATE_RESTART_CMD: "",
          sourceRuntimePrepared: "false",
        })
      : undefined;
  const deadline = Date.now() + timeoutMs;
  const runCommand: RunStepOptions["runCommand"] = (argv, options) =>
    runCommandWithTimeout(argv, {
      ...options,
      env: options.env ?? env,
      timeoutMs: Math.min(options.timeoutMs ?? timeoutMs, Math.max(1, deadline - Date.now())),
      killProcessTree: true,
    });
  const git = createGitCandidateReader(checkout, runCommand, timeoutMs);
  const steps: UpdateStepResult[] = release?.steps ?? [];
  const step = (
    name: string,
    argv: string[],
    cwd: string,
    commandEnv?: NodeJS.ProcessEnv,
  ): RunStepOptions => ({
    env: commandEnv ?? env,
    name,
    argv,
    cwd,
    timeoutMs,
    runCommand,
    stepIndex: steps.length,
    totalSteps: 1,
    results: steps,
  });
  const devTarget = params.sha ? { mode: "detached" as const, ref: params.sha } : params.devTarget;
  const fetched = await fetchGitUpdateTarget({
    root: checkout,
    channel: params.sha ? "dev" : params.tag ? "stable" : params.channel,
    devTarget,
    name: "fetch",
    step,
    workStep: step,
    steps,
  });
  if (!fetched.ok) {
    if (fetched.reason) {
      throw new UpdatePreMutationError(
        fetched.reason,
        "The tracked upstream is no longer available. Refresh the update target and retry.",
      );
    }
    throw new Error(steps.findLast(isFailedUpdateStep)?.stderrTail || "Git target fetch failed.");
  }
  let cached: GitUpdateTarget | undefined;
  const readTarget = async (sha: string): Promise<GitUpdateTarget> => {
    const manifest = await readGitTargetSchemaVersions({
      runCommand,
      root: checkout,
      revision: sha,
      timeoutMs,
    });
    if (manifest.status === "unreadable") {
      throw new Error(manifest.reason);
    }
    return {
      kind: "git",
      checkout,
      sha,
      version: manifest.version,
      engines: { node: manifest.nodeEngine ?? undefined },
      schemaVersions: manifest.schemaVersions,
    };
  };
  let admitted = false;
  let revision: { sha: string; replayedRoot?: string; walk?: DevUpdateWalk };
  if (!params.sha && !params.tag && params.channel === "dev") {
    const selected = await selectGitCandidate({
      gitRoot: checkout,
      artifactRoot: state ?? checkout,
      frozenLockfile: Boolean(release),
      sourceRuntimePrepared: false,
      devTarget,
      ...fetched,
      needsCheckoutMain: true,
      beforeRuntimeVerified: false,
      defaultCommandEnv: env,
      runCommand,
      timeoutMs,
      steps,
      step,
      workStep: step,
      selection: {
        staging: params.staging,
        onReplaySkipped: params.onReplaySkipped,
        release: release && {
          admit: async (sha) => {
            if (cached?.sha !== sha) {
              cached = await readTarget(sha);
              admitted = await release.admit(cached);
            }
            return admitted;
          },
          finish: (sha, root, candidateEnv) => release.finish(sha, checkout, root, candidateEnv),
        },
      },
    });
    if (selected.status !== "ok") {
      const failed = steps.findLast(isFailedUpdateStep);
      throw new UpdatePreMutationError(
        selected.reason,
        selected.reason === "tracked-upstream-invalid"
          ? "The selected commit is no longer on the tracked upstream. Refresh the update target and retry."
          : failed?.failureFacts?.[0]?.message || failed?.stderrTail || selected.reason,
      );
    }
    revision = {
      sha: selected.candidateSha,
      replayedRoot: selected.replayedRoot,
      walk: selected.walk,
    };
  } else {
    const ref =
      params.sha ??
      params.tag ??
      (params.channel === "dev"
        ? null
        : selectChannelTag((await git(["tag", "--list", "v*"])).split("\n"), params.channel));
    if (!ref) {
      throw new Error("No Git release is available for this channel.");
    }
    revision = { sha: await git(["rev-parse", "--verify", `${ref}^{commit}`]) };
  }
  return {
    ...(cached?.sha === revision.sha ? cached : await readTarget(revision.sha)),
    ...revision,
  };
}
