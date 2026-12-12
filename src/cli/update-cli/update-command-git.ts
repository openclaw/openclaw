import fs from "node:fs/promises";
import path from "node:path";
import {
  gitReleaseForwardingEntry,
  GIT_RELEASE_LAUNCHER,
  resolveGitReleasePrefix,
} from "../../infra/git-release-paths.js";
import { restoreInterruptedNpmPackageRootLink } from "../../infra/package-update-npm-root.js";
import { DEV_BRANCH, type UpdateChannel } from "../../infra/update-channels.js";
import {
  isFullGitObjectId,
  resolveDevUpdateTargetRevision,
  type DevUpdateTarget,
} from "../../infra/update-dev-target.js";
import {
  readGitUpdateFetchTarget,
  resolveGitReleaseCheckout,
  resolveGitUpdateTrackingRef,
} from "../../infra/update-git-metadata.js";
import {
  createGlobalInstallEnv,
  resolveGlobalInstallTarget,
  type ResolvedGlobalInstallTarget,
} from "../../infra/update-global.js";
import {
  DEFAULT_UPDATE_STEP_TIMEOUT_MS,
  UPDATE_RUNNER_TIMEOUT_MS,
} from "../../infra/update-run-timeouts.js";
import { buildUpdateCommandRunner } from "../../infra/update-runner-command.js";
import { createGitStepFactory } from "../../infra/update-runner-git-commands.js";
import { updateGitRelease } from "../../infra/update-runner-git-release.js";
import { readGitTargetSchemaVersions } from "../../infra/update-runner-git-schema.js";
import {
  readBranchName,
  readGitReleaseSource,
  readGitRemoteChannelTarget,
  readGitTargetCommit,
} from "../../infra/update-runner-git-target.js";
import type {
  CommandRunner as UpdateRunnerCommandRunner,
  UpdateRunnerOptions,
  UpdateRunResult,
  UpdateStepProgress,
} from "../../infra/update-runner-types.js";
import { createSystemPackageOwnershipInspection } from "../../infra/update-system-package-ownership.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { defaultRuntime } from "../../runtime.js";
import {
  OPENCLAW_STATE_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  type OpenClawSchemaVersions,
} from "../../state/openclaw-schema-versions.js";
import { retireStandaloneGitWrapper } from "../../update/git-wrapper.js";
import {
  ensureGitCheckout,
  resolveGitInstallDir,
  resolveGlobalManager,
  UpdatePreMutationError,
} from "./shared.js";
import { readPackageUpdateIdentity } from "./update-command-package-identity.js";
import { readOriginalUpdateRecovery } from "./update-command-recovery.js";

type GitInspectionParams = {
  runCommand: UpdateRunnerCommandRunner;
  root: string;
  timeoutMs: number;
};

async function runReadOnlyGitCommand(params: GitInspectionParams & { args: string[] }) {
  return params
    .runCommand(["git", "-C", params.root, ...params.args], {
      cwd: params.root,
      timeoutMs: params.timeoutMs,
    })
    .catch(() => null);
}

type RemoteRevisionResolution =
  | { status: "ok"; revision: string }
  | { status: "missing" }
  | { status: "unreadable"; reason: string; failureCode?: "target-git-cache-stale" };

async function resolveCurrentRemoteBranchRevision(
  params: GitInspectionParams & { useDevDefault: boolean },
): Promise<RemoteRevisionResolution> {
  const readGit = async (...args: string[]) => {
    const result = await runReadOnlyGitCommand({ ...params, args });
    return result?.code === 0 ? result.stdout.trim() || null : null;
  };
  const source = await readGitUpdateFetchTarget(readGit, DEV_BRANCH, params.useDevDefault);
  if (!source) {
    return { status: "missing" };
  }
  const trackingRef = await resolveGitUpdateTrackingRef(readGit, DEV_BRANCH, source);
  const localRevision = trackingRef ? await readGit("rev-parse", trackingRef) : null;
  if (source.remote === ".") {
    return localRevision ? { status: "ok", revision: localRevision } : { status: "missing" };
  }
  const remoteLabel = `${source.remote}/${source.mergeRef.replace(/^refs\/heads\//u, "")}`;
  const remoteResult = await readGit("ls-remote", "--exit-code", source.remote, source.mergeRef);
  const remoteRevision = remoteResult
    ? readExactRemoteRevision(remoteResult, source.mergeRef)
    : null;
  if (!remoteRevision) {
    return {
      status: "unreadable",
      reason: `could not inspect current remote target ${remoteLabel}`,
    };
  }
  return localRevision === remoteRevision
    ? { status: "ok", revision: remoteRevision }
    : {
        status: "unreadable",
        reason: `cached ${trackingRef?.replace(/^refs\/remotes\//u, "") ?? "Git target"} differs from current remote ${remoteLabel}`,
        failureCode: "target-git-cache-stale",
      };
}

function readExactRemoteRevision(stdout: string, ref: string): string | null {
  const matches = stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter((parts) => parts.length === 2 && parts[1] === ref)
    .map((parts) => parts[0] ?? "")
    .filter(isFullGitObjectId);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

async function resolveCurrentRemoteTagRevision(
  params: GitInspectionParams & {
    channel: Exclude<UpdateChannel, "dev" | "extended-stable">;
    releaseTag?: string;
  },
): Promise<{ root: string; revision?: string; metadataUnreadable?: string }> {
  const step = createGitStepFactory(params.root, (name, argv, cwd) => ({
    name,
    argv,
    cwd,
    runCommand: params.runCommand,
    timeoutMs: params.timeoutMs,
    stepIndex: 0,
    totalSteps: 0,
  }));
  const source = await readGitReleaseSource({ ...params, step, tag: params.releaseTag });
  const root = source?.root ?? params.root;
  if (params.releaseTag) {
    return source?.revision
      ? { root, revision: source.revision }
      : { root, metadataUnreadable: "could not resolve the selected Git release tag" };
  }
  const remote = source?.remote;
  if (!remote) {
    return { root, metadataUnreadable: "could not resolve a remote for the selected Git release" };
  }
  const selected = await readGitRemoteChannelTarget({ ...params, root, remote });
  return selected
    ? { root, revision: selected.sha }
    : { root, metadataUnreadable: "could not resolve the selected Git release tag" };
}

export async function inspectGitDryRunTargetSchemaVersions(params: {
  root: string;
  timeoutMs: number;
  channel: UpdateChannel;
  devTarget?: DevUpdateTarget;
  releaseTag?: string;
}): Promise<{
  version?: string;
  sha?: string;
  schemaVersions?: OpenClawSchemaVersions;
  nodeEngine?: string | null;
  metadataUnreadable?: string;
  failureCode?: "target-git-cache-stale";
}> {
  const { runCommand: runUpdateCommand } = await buildUpdateCommandRunner();
  const runCommand: UpdateRunnerCommandRunner = (argv, options) =>
    runUpdateCommand(argv, {
      ...options,
      env: { ...options.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    });
  try {
    let root = params.root;
    let revision: string | null = null;
    if (params.channel === "extended-stable") {
      return { metadataUnreadable: "extended-stable is unavailable for Git updates" };
    }
    const tagChannel = params.releaseTag ? "stable" : params.channel;
    if (params.devTarget && !params.releaseTag) {
      const selected = resolveDevUpdateTargetRevision(params.devTarget);
      if (!isFullGitObjectId(selected)) {
        return {
          metadataUnreadable: "the explicit symbolic Git target requires a fetch to verify",
        };
      }
      revision = selected;
    } else if (tagChannel !== "dev") {
      const resolved = await resolveCurrentRemoteTagRevision({
        runCommand,
        root,
        timeoutMs: params.timeoutMs,
        channel: tagChannel,
        releaseTag: params.releaseTag,
      });
      if (resolved.metadataUnreadable) {
        return { metadataUnreadable: resolved.metadataUnreadable };
      }
      root = resolved.root;
      revision = resolved.revision ?? null;
    } else {
      const branch = await readBranchName(runCommand, root, params.timeoutMs);
      const resolved = await resolveCurrentRemoteBranchRevision({
        runCommand,
        root,
        timeoutMs: params.timeoutMs,
        useDevDefault: branch !== DEV_BRANCH,
      });
      if (resolved.status === "ok") {
        revision = resolved.revision;
      } else if (resolved.status === "unreadable") {
        return { metadataUnreadable: resolved.reason, failureCode: resolved.failureCode };
      }
    }
    if (!revision) {
      return { metadataUnreadable: "could not resolve the selected Git target" };
    }
    // Implicit release selection already verified its commit; pins use the same owner.
    if (params.releaseTag || params.devTarget || params.channel === "dev") {
      revision = await readGitTargetCommit({ ...params, root, sha: revision, runCommand });
    }
    const target = await readGitTargetSchemaVersions({
      runCommand,
      root,
      revision,
      timeoutMs: params.timeoutMs,
    });
    return target.status === "ok"
      ? {
          version: target.version,
          sha: revision,
          schemaVersions: target.schemaVersions,
          nodeEngine: target.nodeEngine,
        }
      : {
          sha: revision,
          metadataUnreadable: target.reason,
          ...(target.reason.startsWith("git show ")
            ? { failureCode: "target-git-cache-stale" as const }
            : {}),
        };
  } catch (error) {
    if (!(error instanceof UpdatePreMutationError)) {
      throw error;
    }
    return {
      metadataUnreadable: error.message,
      ...(error.reason === "target-git-cache-stale" ? { failureCode: error.reason } : {}),
    };
  }
}

export async function updateGitInstall(params: {
  root: string;
  switchToGit: boolean;
  deferReleaseActivation?: boolean;
  installKind: "git" | "package" | "unknown";
  timeoutMs: number | undefined;
  startedAt: number;
  progress: UpdateStepProgress;
  channel: UpdateChannel;
  devTarget?: DevUpdateTarget;
  beforeGitMutation: UpdateRunnerOptions["beforeGitMutation"];
  validateCandidate: UpdateRunnerOptions["validateCandidate"];
  assertCurrent?: () => void;
  nodeRunner?: string;
  inspectGitTarget: (
    target: Parameters<UpdateRunnerOptions["inspectGitTarget"]>[0],
    installTarget?: ResolvedGlobalInstallTarget,
  ) => Promise<void>;
}): Promise<UpdateRunResult> {
  const assertCurrent = params.assertCurrent;
  const updateRoot = params.switchToGit ? resolveGitInstallDir() : params.root;
  const effectiveTimeout = params.timeoutMs ?? DEFAULT_UPDATE_STEP_TIMEOUT_MS;
  const pkgOwnership = createSystemPackageOwnershipInspection(effectiveTimeout);
  await pkgOwnership.assertUnowned(updateRoot);
  const installTarget = params.switchToGit
    ? await resolveGlobalInstallTarget({
        manager: await resolveGlobalManager({
          root: params.root,
          installKind: params.installKind,
          timeoutMs: effectiveTimeout,
          pkgOwnership,
        }),
        runCommand: runCommandWithTimeout,
        timeoutMs: effectiveTimeout,
        pkgRoot: params.root,
        pkgOwnership,
      })
    : null;
  const previousPackage = installTarget
    ? await readPackageUpdateIdentity(installTarget.packageRoot ?? params.root)
    : undefined;
  // A package-to-Git switch clones the checkout; its first release is a fresh worktree of it.
  const checkout = params.switchToGit
    ? await ensureGitCheckout({
        dir: updateRoot,
        assertCurrent,
        env: await createGlobalInstallEnv(undefined, installTarget ?? {}),
        timeoutMs: effectiveTimeout,
        progress: params.progress,
      })
    : null;
  const cloneSteps = checkout?.step ? [checkout.step] : [];
  if (checkout?.step && checkout.step.exitCode !== 0) {
    return {
      status: "error",
      mode: "git",
      root: params.root,
      reason: "git-clone-failed",
      recovery: await readOriginalUpdateRecovery(params, effectiveTimeout),
      steps: cloneSteps,
      durationMs: Date.now() - params.startedAt,
    };
  }
  const gitRoot = checkout?.checkoutDir ?? updateRoot;
  const result = await updateGitRelease({
    ...(await buildUpdateCommandRunner(undefined, assertCurrent)),
    gitRoot,
    previousPackageRoot: installTarget ? (installTarget.packageRoot ?? params.root) : undefined,
    timeoutMs: params.timeoutMs ?? UPDATE_RUNNER_TIMEOUT_MS,
    startedAt: params.startedAt,
    opts: {
      deferReleaseActivation: params.deferReleaseActivation,
      releaseNode: params.nodeRunner,
      timeoutMs: params.timeoutMs,
      progress: params.progress,
      channel: params.channel,
      devTarget: params.devTarget,
      beforeGitMutation: async (target) => {
        await params.beforeGitMutation(target);
        await createSystemPackageOwnershipInspection(effectiveTimeout).assertUnowned(gitRoot);
        assertCurrent?.();
      },
      inspectGitTarget: async (target) => {
        if (
          params.devTarget?.mode === "detached" &&
          params.devTarget.cursor &&
          target.schemaVersions &&
          (target.schemaVersions.state > OPENCLAW_STATE_SCHEMA_VERSION ||
            target.schemaVersions.agent > OPENCLAW_AGENT_SCHEMA_VERSION)
        ) {
          throw new UpdatePreMutationError(
            "requires-release-trial",
            "This fallback raises a database schema. Select it directly for a release trial.",
          );
        }
        await params.inspectGitTarget(target, installTarget ?? undefined);
      },
      validateCandidate: params.validateCandidate,
    },
  });
  const steps = [...cloneSteps, ...result.steps];
  if (result.status === "ok" && result.root) {
    // `openclaw` on PATH resolves through the npm package path or the installer's wrapper, both
    // written for the checkout; they now run the release. A release-driven update (the Control
    // UI, or `openclaw` started from a release or the old lib/node_modules link) has a root under
    // the release prefix, so the checkout comes from the release's Git common directory: the main
    // repository, so PATH entries written for a linked-worktree checkout are matched only from
    // that checkout.
    // Real paths: a state directory reached through a symlink (macOS /tmp) still matches.
    const realOf = (entry: string) => fs.realpath(entry).catch(() => path.resolve(entry));
    const releaseDriven = !path
      .relative(await realOf(resolveGitReleasePrefix()), await realOf(gitRoot))
      .startsWith("..");
    let checkoutRoot: string | undefined = gitRoot;
    const warnings: string[] = [];
    if (releaseDriven) {
      try {
        checkoutRoot = await resolveGitReleaseCheckout(result.root, gitRoot, effectiveTimeout);
      } catch (error) {
        // Core publication already succeeded. Failed optional discovery must stay visible
        // without guessing which checkout's installer commands should be changed.
        checkoutRoot = undefined;
        warnings.push(
          `Could not inspect the release checkout for command attachment: ${String(error)}`,
        );
      }
    }
    if (checkoutRoot) {
      const verifiedCheckout = checkoutRoot;
      const releaseRoot = result.root;
      const packageRoots = installTarget?.packageRoot
        ? [installTarget.packageRoot]
        : await findGlobalPackagesLinkedTo(verifiedCheckout, effectiveTimeout);
      warnings.push(
        ...[
          ...(await Promise.all(
            packageRoots.map((packageRoot) =>
              exposeGlobalPackageThroughRelease(packageRoot, releaseRoot, verifiedCheckout),
            ),
          )),
          // Historical candidates predate readiness attachment. Retire this caller with that route.
          (
            await retireStandaloneGitWrapper({
              previousRoot: verifiedCheckout,
              replacementRoot: result.root,
              assertCurrent,
            })
          ).error,
        ].filter((warning): warning is string => Boolean(warning)),
      );
    }
    for (const warning of warnings) {
      defaultRuntime.error(`Warning: ${warning}`);
      steps.push({
        name: "git-release-cli",
        command: "point `openclaw` on PATH at the release launcher",
        cwd: checkoutRoot ?? gitRoot,
        durationMs: 0,
        exitCode: 0,
        advisory: { kind: "recoverable-maintenance", message: warning },
      });
    }
  }
  return {
    ...result,
    before: previousPackage ?? result.before,
    steps,
    durationMs: Date.now() - params.startedAt,
  };
}

/** Global packages (npm, pnpm or Bun) linked to this checkout, by a user or an earlier switch. */
async function findGlobalPackagesLinkedTo(checkout: string, timeoutMs: number) {
  // A checkout is linked globally with `npm link`, `pnpm add -g openclaw@link:` or `bun link`;
  // whichever bin directory is first on PATH must run the release, so every link moves.
  const linked = new Set<string>();
  for (const manager of ["npm", "pnpm", "bun"] as const) {
    const target = await resolveGlobalInstallTarget({
      manager,
      runCommand: runCommandWithTimeout,
      timeoutMs,
    }).catch(() => null);
    const packageRoot = target?.packageRoot;
    if (!packageRoot) {
      continue;
    }
    // A swap killed between its two renames left the link under its backup name.
    if (!(await fs.lstat(packageRoot).catch(() => null))) {
      await restoreInterruptedNpmPackageRootLink(
        path.dirname(packageRoot),
        packageRoot,
        checkout,
        false,
      ).catch(() => undefined);
    }
    if (await isLinkTo(packageRoot, checkout)) {
      linked.add(packageRoot);
    }
  }
  return [...linked];
}

async function isLinkTo(link: string, dir: string): Promise<boolean> {
  if (!(await fs.lstat(link).catch(() => null))?.isSymbolicLink()) {
    return false;
  }
  const [linked, real] = await Promise.all(
    [link, dir].map((entry) => fs.realpath(entry).catch(() => null)),
  );
  return linked !== null && linked === real;
}

/**
 * Point the global npm package's `openclaw.mjs`, which its bin shims run, at the release launcher,
 * so `openclaw` on PATH runs the release the launcher selects (a `--no-restart` target is pending
 * until the next Gateway start) and a foreground Gateway start counts toward the trial. The rest
 * of the package stays: this updater and a running Gateway still load from it, and an old service
 * definition may still name its `dist/index.js`. Its disk space stays used until a switch back to
 * npm replaces it (destination ownership recognizes this exact entry).
 *
 * The legacy updater switched to Git by linking the global package to the checkout, which
 * it then rebuilt in place. Releases never rebuild the checkout, so that link is replaced by a
 * directory holding only the entries (writing through it would edit the checkout). Its
 * `dist/index.js` also starts the launcher, for a service definition that names the package path
 * and is not refreshed (`--no-restart`). Other links (a pnpm store path) are written through, as
 * before. The link moves to the backup name npm package updates use, so a process killed before
 * the stage takes its place leaves it where the next Git update puts it back and retries.
 */
export async function exposeGlobalPackageThroughRelease(
  packageRoot: string,
  slot: string,
  checkout: string,
): Promise<string | undefined> {
  const launcher = path.join(path.dirname(slot), GIT_RELEASE_LAUNCHER);
  const contents = gitReleaseForwardingEntry(launcher);
  const linked = await isLinkTo(packageRoot, checkout);
  const stage = `${packageRoot}.release-${process.pid}`;
  const backup = path.join(
    path.dirname(packageRoot),
    `.openclaw.package-backup-${process.pid}-${Date.now()}`,
  );
  let moved = false;
  try {
    if (linked) {
      await fs.mkdir(path.join(stage, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(stage, "package.json"),
        `${JSON.stringify({ name: "openclaw", private: true, type: "module", bin: { openclaw: "openclaw.mjs" } })}\n`,
      );
      await fs.writeFile(path.join(stage, "dist", "index.js"), contents);
      await fs.writeFile(path.join(stage, "openclaw.mjs"), contents, { mode: 0o755 });
      await fs.rename(packageRoot, backup);
      moved = true;
      await fs.rename(stage, packageRoot);
      moved = false;
      await fs.unlink(backup).catch(() => {});
    } else {
      await fs.writeFile(stage, contents, { mode: 0o755 });
      await fs.rename(stage, path.join(packageRoot, "openclaw.mjs"));
    }
    return undefined;
  } catch (error) {
    if (moved) {
      await fs.rename(backup, packageRoot).catch(() => {});
    }
    await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    return `${packageRoot} could not start ${launcher} (${String(error)}); \`openclaw\` on PATH still starts the previous build.`;
  }
}
