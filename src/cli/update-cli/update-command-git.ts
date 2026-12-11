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
  resolveDevUpdateTargetRevision,
  type DevUpdateTarget,
} from "../../infra/update-dev-target.js";
import {
  readGitUpdateFetchTarget,
  resolveGitUpdateTrackingRef,
} from "../../infra/update-git-metadata.js";
import type { CommandRunner as GlobalCommandRunner } from "../../infra/update-global-command-runner.js";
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
import { updateGitRelease } from "../../infra/update-runner-git-release.js";
import { readGitTargetSchemaVersions } from "../../infra/update-runner-git-schema.js";
import {
  readBranchName,
  selectChannelTag,
  selectGitReleaseRemote,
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
import { resolveGitReleaseCheckout, retireStandaloneGitWrapper } from "../../update/git-wrapper.js";
import {
  ensureGitCheckout,
  resolveGitInstallDir,
  resolveGlobalManager,
  UpdatePreMutationError,
} from "./shared.js";
import { readPackageUpdateIdentity } from "./update-command-package-identity.js";
import { readOriginalUpdateRecovery } from "./update-command-recovery.js";

type GitInspectionParams = {
  runCommand: GlobalCommandRunner;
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
    .filter((sha) => /^[0-9a-f]{40,64}$/iu.test(sha));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function readRemoteTagRevisions(stdout: string): Map<string, string> | null {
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

async function resolveCurrentRemoteTagRevision(
  params: GitInspectionParams & {
    channel: Exclude<UpdateChannel, "dev" | "extended-stable">;
    releaseTag?: string;
  },
): Promise<{ revision?: string; metadataUnreadable?: string }> {
  const remoteList = await runReadOnlyGitCommand({ ...params, args: ["remote"] });
  if (remoteList?.code !== 0) {
    return { metadataUnreadable: "could not inspect configured Git remotes" };
  }
  let remotes = remoteList.stdout
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean);
  if (params.releaseTag) {
    const tracked = await runReadOnlyGitCommand({
      ...params,
      args: ["config", "--get", `branch.${DEV_BRANCH}.remote`],
    });
    if (!tracked || (tracked.code !== 0 && tracked.code !== 1)) {
      return { metadataUnreadable: "could not inspect the Git release remote" };
    }
    const remote = selectGitReleaseRemote(remotes, tracked.stdout.trim());
    remotes = remote ? [remote] : [];
  }
  if (remotes.length === 0) {
    return { metadataUnreadable: "could not resolve a remote for the selected Git release" };
  }
  const tagRevisions = new Map<string, string>();
  for (const remote of remotes) {
    const result = await runReadOnlyGitCommand({
      ...params,
      args: ["ls-remote", "--tags", "--", remote, `refs/tags/${params.releaseTag ?? "v"}*`],
    });
    const remoteTags = result?.code === 0 ? readRemoteTagRevisions(result.stdout) : null;
    if (!remoteTags) {
      return { metadataUnreadable: `could not inspect current release tags from ${remote}` };
    }
    for (const [tag, revision] of remoteTags) {
      const existing = tagRevisions.get(tag);
      if (existing && existing !== revision) {
        return { metadataUnreadable: `release tag ${tag} resolves differently across remotes` };
      }
      tagRevisions.set(tag, revision);
    }
  }
  const tag = params.releaseTag ?? selectChannelTag([...tagRevisions.keys()], params.channel);
  const revision = tag && tagRevisions.get(tag);
  return revision
    ? { revision }
    : { metadataUnreadable: "could not resolve the selected Git release tag" };
}

export async function inspectGitDryRunTargetSchemaVersions(params: {
  root: string;
  timeoutMs: number;
  channel: UpdateChannel;
  devTarget?: DevUpdateTarget;
  releaseTag?: string;
}): Promise<{
  version?: string;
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
  let revision: string | null = null;
  if (params.channel === "extended-stable") {
    return { metadataUnreadable: "extended-stable is unavailable for Git updates" };
  }
  const tagChannel = params.releaseTag ? "stable" : params.channel;
  if (tagChannel !== "dev") {
    const resolved = await resolveCurrentRemoteTagRevision({
      runCommand,
      root: params.root,
      timeoutMs: params.timeoutMs,
      channel: tagChannel,
      releaseTag: params.releaseTag,
    });
    if (resolved.metadataUnreadable) {
      return { metadataUnreadable: resolved.metadataUnreadable };
    }
    revision = resolved.revision ?? null;
  } else if (params.devTarget) {
    const selected = resolveDevUpdateTargetRevision(params.devTarget);
    if (!/^[0-9a-f]{40,64}$/iu.test(selected)) {
      return { metadataUnreadable: "the explicit symbolic Git target requires a fetch to verify" };
    }
    revision = selected;
  } else {
    const branch = await readBranchName(runCommand, params.root, params.timeoutMs);
    const resolved = await resolveCurrentRemoteBranchRevision({
      runCommand,
      root: params.root,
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
  const target = await readGitTargetSchemaVersions({
    runCommand,
    root: params.root,
    revision,
    timeoutMs: params.timeoutMs,
  });
  return target.status === "ok"
    ? {
        version: target.version,
        schemaVersions: target.schemaVersions,
        nodeEngine: target.nodeEngine,
      }
    : {
        metadataUnreadable: target.reason,
        ...(target.reason.startsWith("git show ")
          ? { failureCode: "target-git-cache-stale" as const }
          : {}),
      };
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
    const checkoutRoot = releaseDriven
      ? await resolveGitReleaseCheckout(result.root, gitRoot, effectiveTimeout)
      : gitRoot;
    const releaseRoot = result.root;
    const packageRoots = installTarget?.packageRoot
      ? [installTarget.packageRoot]
      : await findGlobalPackagesLinkedTo(checkoutRoot, effectiveTimeout);
    const warnings = [
      ...(await Promise.all(
        packageRoots.map((packageRoot) =>
          exposeGlobalPackageThroughRelease(packageRoot, releaseRoot, checkoutRoot),
        ),
      )),
      // Historical candidates predate readiness attachment. Retire this caller with that route.
      (
        await retireStandaloneGitWrapper({
          previousRoot: checkoutRoot,
          replacementRoot: result.root,
          assertCurrent,
        })
      ).error,
    ].filter((warning): warning is string => Boolean(warning));
    for (const warning of warnings) {
      defaultRuntime.error(`Warning: ${warning}`);
      steps.push({
        name: "git-release-cli",
        command: "point `openclaw` on PATH at the release launcher",
        cwd: checkoutRoot,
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
