// One update, as the running release does it: admit, resolve, preflight, prepare, check with
// the new code, publish a pending trial. Everything after that belongs to the launcher (the
// switch and its trial) and to the new build (migration at boot, `ready`).
import fs from "node:fs/promises";
import path from "node:path";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import {
  assertGlobalUpdateOwner,
  assertMacosGitForUnownedCheckout,
  ensureGitCheckout,
  resolveGitInstallDir,
  UpdatePreMutationError,
} from "../cli/update-cli/shared.js";
import type { PostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { gitCommandArgv } from "../infra/git-exec.js";
import { withInstallWorkspace } from "../infra/install-source-utils.js";
import { npmBesideNode, resolveNpmCommand } from "../infra/npm-command.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import type { DevUpdateTarget } from "../infra/update-dev-target.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { isPackageTargetAlreadyCurrent } from "../infra/update-global.js";
import { describeUnavailableMacosSystemGit } from "../infra/update-macos-git.js";
import { UPDATE_RUN_DIAGNOSTIC_LIMIT, UPDATE_RUN_TEXT_LIMIT } from "../infra/update-run-limits.js";
import type { UpdateRunPhasePatch } from "../infra/update-run-mutation.types.js";
import { createPluginMaintenanceRetry } from "../infra/update-run-notice.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import type {
  FinishUpdateRunInput,
  UpdateRunPhase,
  UpdateRunRecord,
  UpdateRunStep,
} from "../infra/update-run-record.js";
import { assertUpdateRecoveryAdmission } from "../infra/update-run-recovery-admission.js";
import { DEFAULT_UPDATE_STEP_TIMEOUT_MS } from "../infra/update-run-timeouts.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
} from "../infra/update-run-write.async.js";
import { describeUnsupportedGit } from "../infra/update-runner-git-commands.js";
import { SystemPackageOwnershipError } from "../infra/update-system-package-ownership.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { parsePackageOpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
import { attachLauncher, markForwarding } from "./attach-launcher.js";
import { checkRelease } from "./check-release.js";
import {
  checkUpdateInstallationSlot,
  detectUpdateInstall,
  isNodeOnlyUpdateInstallation,
  resolveInstalledPackageFrontend,
} from "./installation-identity.js";
import { canWriteUpdatePackage } from "./package-write-access.js";
import { checkNodeNpm, preflight } from "./preflight.js";
import { prepareGit, type PrepareResult } from "./prepare-git.js";
import { preparePackage } from "./prepare-package.js";
import {
  captureServingRelease,
  ServingReleaseError,
  verifyServingRelease,
  type ServingRelease,
} from "./serving-release.js";
import {
  acquireUpdateLock,
  allocateStaging,
  createTrialPending,
  hasReleaseUpdateOwner,
  publishStaging,
  readTrial,
  resolvePrefix,
} from "./store.js";
import {
  gitTargetIsCurrent,
  gitTargetSupportsReleaseUpdates,
  devSwitchRoute,
  resolveTarget,
  type GitUpdateTarget,
  type UpdateTarget,
} from "./target.js";

/** Only retire Git's registration at the exact abandoned path; published worktrees have moved. */
async function discardCandidate(root: string, checkout?: string) {
  try {
    if (checkout && (await fs.stat(root).catch(ignoreMissingPath))) {
      const removed = await runCommandWithTimeout(
        gitCommandArgv(checkout, ["worktree", "remove", "--force", "--force", root]),
        { timeoutMs: 30_000, killProcessTree: true },
      );
      if (removed.code !== 0 || removed.killed || removed.signal) {
        defaultRuntime.error(
          `Warning: could not remove the temporary Git worktree ${root}: ${removed.stderr.trim()}`,
        );
      }
    }
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
}

/** Preparation budget; an overrun keeps custody until its owner releases or exits. */
export const PREPARE_DEADLINE_MS = 45 * 60_000;

export type UpdateRunOutcome =
  | { status: "pending"; target: { version: string }; releaseRoot: string }
  | { status: "current"; version: string; pluginsChanged: boolean }
  | { status: "failed"; reason: string; message: string; record: UpdateRunRecord };

/**
 * Prepares and publishes the next release for `runId`. The caller restarts the Gateway when
 * this returns "pending"; the launcher then switches on its next child start.
 */
export async function prepareUpdate(params: {
  runId: string;
  runningRoot: string;
  firstDevSwitch?: {
    devTarget?: DevUpdateTarget;
    refusal?: string;
    start: () => Promise<void>;
  };
  runningVersion: string;
  channel: UpdateChannel;
  tag?: string;
  sha?: string;
  node?: string;
  env?: NodeJS.ProcessEnv;
  /** The operator's overall budget (`--timeout`); without it, the default preparation deadline. */
  timeoutMs?: number;
  /** `--accept-capabilities`: plugin maintenance may accept widened plugin capabilities. */
  acceptCapabilities?: boolean;
}): Promise<UpdateRunOutcome | { status: "in-place"; sha: string }> {
  const timeoutMs = params.timeoutMs ?? PREPARE_DEADLINE_MS;
  const deadline = Date.now() + timeoutMs;
  const buildFirstDevCandidate = Boolean(
    params.firstDevSwitch && !params.firstDevSwitch.devTarget && !params.sha && !params.tag,
  );
  const selectionDeadline = buildFirstDevCandidate
    ? deadline
    : Date.now() + (params.timeoutMs ?? DEFAULT_UPDATE_STEP_TIMEOUT_MS);
  let started = !params.firstDevSwitch;
  const remainingMs = () => {
    if (!started && Date.now() >= selectionDeadline) {
      throw new Error(
        "The update timed out while selecting the Git target. The installation was not switched.",
      );
    }
    return Math.max(1, (started ? deadline : selectionDeadline) - Date.now());
  };
  const env = params.env ?? process.env;
  const prefix = resolvePrefix(env);
  const node = params.node ?? process.execPath;
  const recordStep = (step: UpdateRunStep) => recordUpdateRunStepAsync(params.runId, step, { env });
  const recordPhase = (phase: UpdateRunPhase, patch: UpdateRunPhasePatch = {}) =>
    recordUpdateRunPhaseAsync(params.runId, phase, patch, { env });
  const finishRun = (result: FinishUpdateRunInput) =>
    finishUpdateRunAsync(params.runId, result, { env });
  let serving: ServingRelease;
  // Already current: plugins are still maintained, by the running core; the caller restarts
  // a running Gateway only when they changed.
  const current = async (version: string): Promise<UpdateRunOutcome> => {
    await verifyServingRelease(serving);
    const { plugins, step, nextAction } = await runPluginMaintenance({
      root: serving.root,
      node,
      env,
      channel: params.channel,
      timeoutMs: remainingMs(),
      acceptCapabilities: params.acceptCapabilities,
    });
    await recordStep(step);
    await finishRun({
      status: "skipped",
      reason: "already-current",
      ...(nextAction ? { nextAction } : {}),
    });
    return { status: "current", version, pluginsChanged: plugins?.changed === true };
  };
  const fail = async (
    reason: string,
    message: string,
    output?: string,
  ): Promise<UpdateRunOutcome> => {
    if (!started) {
      throw new UpdatePreMutationError(reason, message);
    }
    // The ledger bounds detail from the head; preserve the command's final error first.
    const detail = output
      ? sliceUtf16Safe(stripAnsi(output).trim(), -UPDATE_RUN_TEXT_LIMIT)
      : undefined;
    const record = await finishRun({
      status: "failed",
      reason,
      nextAction: message,
      ...(detail ? { diagnostics: { failure: { step: "outcome", detail } } } : {}),
    });
    return { status: "failed", reason, message, record };
  };
  let staging: Awaited<ReturnType<typeof allocateStaging>> | undefined;
  let releaseRoot: string | undefined;
  let gitCheckout: string | undefined;
  try {
    const lock = await acquireUpdateLock({ runId: params.runId, deadlineMs: timeoutMs }, prefix);
    if (!lock.acquired) {
      return await fail("update-running", `Update ${lock.lock.runId} is already running.`);
    }
    try {
      const trial = await readTrial(prefix);
      if (trial && ["pending", "trial", "restoring"].includes(trial.phase)) {
        return await fail(
          "update-running",
          "Another update is switching releases; if no Gateway is starting, it is waiting for one. Restart the service with `openclaw gateway restart`, or if you run it yourself, stop it if it is running, then start it with `openclaw gateway run`; then update again.",
        );
      }
      await checkUpdateInstallationSlot(params.runningRoot, env);
      await assertUpdateRecoveryAdmission({ env });
      serving = await captureServingRelease({
        runningRoot: params.runningRoot,
        runningVersion: params.runningVersion,
        prefix,
        trial,
        env,
      });
      const runningRoot = serving.root;
      const settlePreviousRuns = async () => {
        if (serving.selection) {
          await recordPhase("requested", {
            before: {
              version: serving.version,
              sha: serving.sha,
              buildId: serving.selection.capture.release.build,
            },
          });
        }
        // Settle the recorded outcome before another update can replace its only receipt.
        await settleTrialHistory(trial, undefined, env);
        for (;;) {
          const unfinished = await listUpdateRunsAsync(
            {
              active: true,
              limit: 100,
              excludeRunIds: [params.runId],
            },
            { env },
            { current: true },
          );
          if (unfinished.length === 0) {
            break;
          }
          for (const run of unfinished) {
            await finishUpdateRunAsync(
              run.runId,
              { status: "failed", reason: "interrupted" },
              { env },
            );
          }
        }
      };
      if (started) {
        await settlePreviousRuns();
      }
      const missingGit = await describeUnavailableMacosSystemGit(runCommandWithTimeout, {
        timeoutMs: Math.min(10_000, remainingMs()),
      });
      const install = missingGit
        ? ({ kind: "package" } as const)
        : await detectUpdateInstall(runningRoot);
      if (
        install.kind === "package" &&
        !(await hasReleaseUpdateOwner(env)) &&
        (await isNodeOnlyUpdateInstallation(env))
      ) {
        return await fail(
          "package-installer-owned",
          "No local Gateway can activate a release trial on this node-only installation. Nothing was staged. Rerun openclaw update to use its package installer.",
        );
      }
      try {
        const ownership = {
          root: runningRoot,
          installKind: install.kind,
          timeoutMs: remainingMs(),
        };
        await assertGlobalUpdateOwner(ownership);
        if (missingGit) {
          await assertMacosGitForUnownedCheckout(ownership, { missingGit });
        }
      } catch (error) {
        if (
          error instanceof SystemPackageOwnershipError ||
          error instanceof UpdatePreMutationError
        ) {
          return await fail(error.reason, error.message);
        }
        throw error;
      }
      let destination = install;
      if (params.firstDevSwitch) {
        if (install.kind !== "package") {
          return await fail(
            "installation-mismatch",
            "A first switch to dev must start from a package installation.",
          );
        }
        if (
          serving.selection &&
          (trial?.phase !== "rolled-back" ||
            (await getUpdateRunAsync(trial.runId, { env }))?.target.kind !== "git")
        ) {
          return await fail(
            "installation-mismatch",
            "The resident launcher owns this installation. Only a rolled-back switch from a package to Git can be retried here. The installation was not switched.",
          );
        }
        const dir = resolveGitInstallDir();
        const unsupported = await describeUnsupportedGit(runCommandWithTimeout, {
          cwd: runningRoot,
          timeoutMs: remainingMs(),
        });
        if (unsupported) {
          throw new UpdatePreMutationError("git-version-unsupported", unsupported);
        }
        const { checkoutDir, step } = await ensureGitCheckout({ dir, timeoutMs: remainingMs() });
        if (step && step.exitCode !== 0) {
          throw new UpdatePreMutationError(
            "git-clone-failed",
            step.stderrTail ||
              "Could not clone the OpenClaw checkout. The current version is still running.",
          );
        }
        destination = { kind: "git", checkout: checkoutDir };
      }
      const nodeNpm =
        isBunRuntime(node) || (node === process.execPath && process.versions.bun)
          ? undefined
          : npmBesideNode(node);
      if (destination.kind === "package" && nodeNpm) {
        const refusal = await checkNodeNpm(nodeNpm, env, Math.min(10_000, remainingMs()));
        if (refusal) {
          return await fail("missing-tool", refusal.message, refusal.detail);
        }
      }
      gitCheckout = destination.kind === "git" ? destination.checkout : undefined;
      staging = await allocateStaging(destination, prefix);
      const firstDevTrialSupported = async (target: GitUpdateTarget) => {
        const route = await devSwitchRoute(target, serving, remainingMs());
        const supported =
          route !== "in-place" && (await gitTargetSupportsReleaseUpdates(target, remainingMs()));
        remainingMs();
        if (!supported && route === "requires-trial") {
          throw new UpdatePreMutationError(
            "release-updates-unsupported",
            "This commit raises a database schema but cannot start a release trial. The current installation was not switched.",
          );
        }
        if (supported && params.firstDevSwitch?.refusal) {
          throw new UpdatePreMutationError("unsupported-option", params.firstDevSwitch.refusal);
        }
        return supported;
      };
      const checkTarget = async (target: UpdateTarget) => {
        // Keep the final check: access can change after campaign admission.
        if (!(await canWriteUpdatePackage(runningRoot, install.kind, env))) {
          throw new UpdatePreMutationError(
            "package-not-writable",
            `The global package at ${runningRoot} is not writable. Run the update as the user that owns it${process.platform !== "win32" ? ", or, if OpenClaw runs as a system service, run: sudo openclaw update" : "."}`,
          );
        }
        const checked = await preflight({
          target,
          runningRoot,
          gitWorktree: params.firstDevSwitch ? gitCheckout : undefined,
          prefix,
          node,
          env,
        });
        if (!checked.ok) {
          throw new UpdatePreMutationError(checked.reason, checked.message);
        }
      };
      // A first switch does not own a ledger row or channel setting until the installer is known.
      const buildSteps: UpdateRunStep[] = [];
      const onStep = async (name: string, status: "in_progress" | "completed") => {
        const step: UpdateRunStep = {
          step: `prepare:${name}`,
          status,
          ...(status === "in_progress" ? { startedAtMs: Date.now() } : { endedAtMs: Date.now() }),
        };
        if (started) {
          await recordStep(step);
        } else {
          buildSteps.push(step);
        }
      };
      const stagingPath = staging.path;
      const buildGit = (target: GitUpdateTarget, buildEnv = env) =>
        prepareGit({
          ...target,
          runningRoot,
          staging: stagingPath,
          node,
          env: buildEnv,
          timeoutMs: remainingMs(),
          onStep,
        });
      let selectedBuild: PrepareResult | undefined;
      let trialSupported: boolean | undefined;
      let target: UpdateTarget;
      try {
        target = await resolveTarget({
          devTarget: params.firstDevSwitch?.devTarget,
          kind: destination.kind,
          channel: params.channel,
          checkout: gitCheckout,
          tag: params.tag,
          sha: params.sha,
          timeoutMs: remainingMs(),
          staging: staging.path,
          buildDevCandidate: buildFirstDevCandidate
            ? async (candidate) => {
                trialSupported = await firstDevTrialSupported(candidate);
                if (trialSupported) {
                  await checkTarget(candidate);
                }
                selectedBuild = await withInstallWorkspace("dev-candidate-", (state) =>
                  buildGit(candidate, {
                    ...env,
                    OPENCLAW_HOME: state,
                    OPENCLAW_STATE_DIR: state,
                    OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
                    OPENCLAW_AGENT_DIR: path.join(state, "agent"),
                  }),
                );
                remainingMs();
                if (selectedBuild.ok) {
                  return true;
                }
                if (!selectedBuild.tryOlder) {
                  throw new UpdatePreMutationError(selectedBuild.reason, selectedBuild.stderrTail);
                }
                buildSteps.push({
                  step: `prepare:${candidate.sha.slice(0, 12)}`,
                  status: "failed",
                  detail: sliceUtf16Safe(
                    stripAnsi(selectedBuild.stderrTail),
                    -UPDATE_RUN_TEXT_LIMIT,
                  ),
                  endedAtMs: Date.now(),
                });
                return false;
              }
            : undefined,
          onReplaySkipped: async (detail) => {
            if (started) {
              await recordStep({ step: "prepare:local-replay", status: "completed", detail });
            } else {
              defaultRuntime.error(detail);
            }
          },
        });
      } catch (error) {
        if (
          error instanceof UpdatePreMutationError &&
          error.reason === "preflight-no-good-commit" &&
          selectedBuild &&
          !selectedBuild.ok
        ) {
          return await fail(selectedBuild.reason, selectedBuild.stderrTail);
        }
        return error instanceof UpdatePreMutationError
          ? await fail(error.reason, error.message)
          : await fail("no-target", `No update target: ${formatErrorMessage(error)}`);
      }
      if (params.firstDevSwitch && target.kind === "git") {
        if (!(trialSupported ?? (await firstDevTrialSupported(target)))) {
          return { status: "in-place", sha: target.sha };
        }
        await params.firstDevSwitch.start();
        started = true;
        await settlePreviousRuns();
      }
      const frontend = params.tag?.startsWith("file:")
        ? await resolveInstalledPackageFrontend(path.resolve(params.tag.slice(5)))
        : undefined;
      await recordPhase("staging", {
        target: {
          kind: target.kind,
          version: target.version,
          ...(target.kind === "git" ? { sha: target.sha } : {}),
        },
      });
      for (const step of buildSteps) {
        await recordStep(step);
      }
      if (
        target.kind === "package" &&
        isPackageTargetAlreadyCurrent({
          currentVersion: serving.version,
          targetVersion: target.version,
          target: target.spec,
        })
      ) {
        return await current(target.version);
      }
      // The serving build decides, not the checkout HEAD: a pull without a rebuild still runs the
      // old code. An unknown build commit prepares a release.
      if (
        install.kind === "git" &&
        target.kind === "git" &&
        (await gitTargetIsCurrent(target, serving.sha, remainingMs()))
      ) {
        return await current(target.version ?? serving.version);
      }
      const releases = path.join(prefix, "releases");
      const globalPackage =
        install.kind === "package" && !runningRoot.startsWith(releases + path.sep);
      if (!selectedBuild) {
        await checkTarget(target);
      }
      if (
        target.kind === "git" &&
        !params.firstDevSwitch &&
        !(await gitTargetSupportsReleaseUpdates(target, remainingMs()))
      ) {
        return await fail(
          "release-updates-unsupported",
          `This commit predates release updates. In your OpenClaw Git checkout, run: git checkout ${target.sha} && pnpm install --frozen-lockfile && pnpm build && pnpm ui:build. The current version is still running.`,
        );
      }
      const prepared: PrepareResult =
        target.kind === "git"
          ? (selectedBuild ?? (await buildGit(target)))
          : await preparePackage({
              spec: target.spec,
              archivePath: target.archivePath,
              staging: staging.path,
              npm: nodeNpm ? [nodeNpm] : resolveNpmCommand([]),
              node,
              timeoutMs: remainingMs(),
              env,
              onStep,
            });
      if (!prepared.ok) {
        return await fail(
          prepared.reason,
          "The new version could not be built. The current version is still running.",
          prepared.stderrTail,
        );
      }
      if (!prepared.version) {
        return await fail("metadata-failed", "Prepared release has no package version.");
      }
      // An explicit artifact can be rebuilt at the same version: only the same known build
      // identity is current. Missing identity is not equality.
      if (
        target.kind === "package" &&
        prepared.buildId &&
        prepared.version === serving.version &&
        prepared.buildId === (await readBuiltGatewayBuildId(runningRoot))
      ) {
        return await current(prepared.version);
      }
      await recordPhase("validating");
      // Missing modules identify an unsupported old target; command failures never bypass checks.
      if (target.kind === "package") {
        const modules = await fs.readdir(path.join(prepared.releaseRoot, "dist"));
        if (
          !["check-release", "gateway-trial"].every((name) =>
            modules.some((file) => new RegExp(`^${name}(?:-[\\w-]+)?\\.m?js$`).test(file)),
          )
        ) {
          return await fail(
            "release-updates-unsupported",
            `This version predates release updates. To install it manually, run: npm i -g ${JSON.stringify(`openclaw@${target.version}`)}. The current version is still running.`,
          );
        }
      }
      const checkStartedAtMs = Date.now();
      const verdict = await runCheckRelease(prepared.releaseRoot, node, env, deadline - Date.now());
      if (verdict.candidate) {
        await recordPhase("validating", {
          origin: {
            releaseAdmission: {
              owner: "candidate",
              candidateVersion: prepared.version,
              verdict: verdict.ok ? "admit" : "refuse",
              ...(verdict.reason ? { reason: verdict.reason } : {}),
              warnings: (verdict.candidate.warnings ?? []).slice(0, UPDATE_RUN_DIAGNOSTIC_LIMIT),
            },
          },
          step: {
            step: "candidate-release-check",
            status: verdict.ok ? "completed" : "failed",
            startedAtMs: checkStartedAtMs,
            endedAtMs: Date.now(),
          },
        });
      }
      if (!verdict.ok) {
        return await fail(
          "release-check-failed",
          `The new version failed its checks: ${verdict.reason ?? "unknown"}. The current version is still running.`,
          verdict.detail,
        );
      }
      await verifyServingRelease(serving);
      releaseRoot = await publishStaging(staging);
      staging = undefined;
      if (target.kind === "git") {
        // The worktree was registered at its staging path; record where it now lives.
        const repaired = await runCommandWithTimeout(
          ["git", "-C", target.checkout, "worktree", "repair", releaseRoot],
          { timeoutMs: 30_000 },
        );
        if (repaired.code !== 0) {
          return await fail(
            "release-registration-failed",
            "The new version could not be registered with Git. The current version is still running.",
            repaired.stderr,
          );
        }
      }
      // Preserve the selected runtime even when a newer linked worktree invoked this update.
      const warnings: string[] = [];
      const { launcher, previous } = await attachLauncher({
        prefix,
        runningRoot,
        selected: serving.selection?.capture.target,
        convertService: globalPackage,
        env,
        warn: (message) => warnings.push(message),
      });
      if (warnings.length > 0) {
        await recordStep({
          step: "service-definition",
          status: "completed",
          detail: warnings.join("\n"),
        });
      }
      // Older releases lack post-ready maintenance, but a lower semver can still have
      // newer schemas. Never let that candidate migrate live state before the trial.
      if ((compareSemverStrings(serving.version, prepared.version) ?? 0) > 0) {
        const schemas = parsePackageOpenClawSchemaVersions(
          JSON.parse(await fs.readFile(path.join(releaseRoot, "package.json"), "utf8")),
        );
        if (
          !schemas ||
          (serving.schemas &&
            schemas.state <= serving.schemas.state &&
            schemas.agent <= serving.schemas.agent)
        ) {
          const { step } = await runPluginMaintenance({
            root: releaseRoot,
            node,
            env,
            channel: params.channel,
            timeoutMs: remainingMs(),
            acceptCapabilities: params.acceptCapabilities,
          });
          await recordStep(step);
        }
      }
      // Only an admitted global frontend is attached; arbitrary local artifacts stay independent.
      if (frontend) {
        try {
          await markForwarding(frontend.root, launcher, prefix);
        } catch (error) {
          await recordStep({
            step: "forwarding",
            status: "failed",
            detail: `The npm entry could not be attached to the resident launcher: ${formatErrorMessage(error)}. It remains a separate CLI.`,
          });
        }
      }
      await recordPhase("activating", {
        after: {
          version: prepared.version,
          ...(prepared.buildId ? { buildId: prepared.buildId } : {}),
        },
      });
      await verifyServingRelease(serving);
      await createTrialPending(
        {
          runId: params.runId,
          target: path.relative(prefix, releaseRoot),
          previous,
          version: prepared.version,
          buildId: prepared.buildId,
          ...(params.acceptCapabilities !== undefined
            ? { acceptCapabilities: params.acceptCapabilities }
            : {}),
        },
        prefix,
      );
      return { status: "pending", target: { version: prepared.version }, releaseRoot };
    } finally {
      const abandonedRoot = staging?.releaseRoot ?? releaseRoot;
      // Trial publication can succeed before its directory sync reports an error.
      if (
        abandonedRoot &&
        (!releaseRoot || (await readTrial(prefix))?.target !== path.relative(prefix, releaseRoot))
      ) {
        await discardCandidate(abandonedRoot, gitCheckout).catch(() => undefined);
      }
      await lock.release().catch(() => undefined);
    }
  } catch (error) {
    if (!started) {
      throw error;
    }
    if (error instanceof ServingReleaseError || error instanceof UpdatePreMutationError) {
      return await fail(error.reason, error.message);
    }
    return await fail(
      "update-failed",
      "The update failed before anything changed. The current version is still running.",
      // Exceptions put the cause first; fail() retains command-output tails.
      sliceUtf16Safe(formatUncaughtError(error), 0, UPDATE_RUN_TEXT_LIMIT),
    );
  }
}

/** The candidate checks its serving path within the time left in the overall update budget. */
export async function runCheckRelease(
  root: string,
  node: string,
  env: NodeJS.ProcessEnv,
  leftMs: number,
) {
  if (leftMs <= 0) {
    return { ok: false, reason: "timed out", detail: "" };
  }
  const result = await runReleaseCommand(
    root,
    node,
    env,
    ["--timeout", String(Math.ceil(leftMs / 1000)), "check-release", "--json"],
    leftMs,
  );
  // SAFETY: the child is this release's own `update check-release --json`, which writes checkRelease's result.
  const parsed = result.parsed as Awaited<ReturnType<typeof checkRelease>> | undefined;
  if (!parsed) {
    return {
      ok: false,
      reason: result.code === null ? "timed out" : `exited ${result.code}`,
      detail: result.stderr,
    };
  }
  const failed = parsed.surfaces.filter((surface) => surface.error);
  return {
    ok: parsed.ok && result.code === 0,
    candidate: parsed,
    reason: parsed.reason,
    detail: failed.map((s) => `${s.plugin}/${s.surface}: ${s.error}`).join("\n") || result.stderr,
  };
}

/** Reports plugin maintenance separately from core activation. */
export async function runPluginMaintenance(params: {
  root: string;
  node: string;
  env: NodeJS.ProcessEnv;
  channel: UpdateChannel;
  timeoutMs: number;
  acceptCapabilities?: boolean;
  windowsBoot?: boolean;
}): Promise<{
  plugins: PostCorePluginUpdateResult | undefined;
  step: UpdateRunStep;
  nextAction?: string;
}> {
  const { root, node, env, timeoutMs } = params;
  const startedAtMs = Date.now();
  const args = [
    params.windowsBoot ? "plugins-on-boot" : "plugins",
    "--json",
    "--channel",
    params.channel,
    "--timeout",
    String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    ...(params.acceptCapabilities ? ["--accept-capabilities"] : []),
  ];
  // The maintenance CLI must unwind package work and release its lease before the next boot.
  const result = await runReleaseCommand(root, node, env, args, timeoutMs, 5_000);
  // SAFETY: the child is this release's own `update plugins --json`, which writes updatePluginsAfterCoreUpdate's result.
  const plugins = result.parsed as PostCorePluginUpdateResult | undefined;
  if (plugins) {
    // A later convergence repair supersedes an earlier failure for the same plugin.
    plugins.npm.outcomes = [
      ...new Map(plugins.npm.outcomes.map((outcome) => [outcome.pluginId, outcome])).values(),
    ];
  }
  const failures = plugins?.npm.outcomes.filter((outcome) => outcome.status === "error") ?? [];
  // Failed maintenance remains a failed step, not a failed core update.
  const failed =
    result.code !== 0 ||
    !plugins ||
    plugins.status === "error" ||
    plugins.sync.errors.length > 0 ||
    failures.length > 0;
  const messages = plugins
    ? [
        ...(plugins.warnings ?? []).map((warning) => warning.message),
        ...plugins.sync.warnings,
        ...plugins.sync.errors,
        ...failures.map((outcome) => outcome.message),
        ...(plugins.reason ? [plugins.reason] : []),
      ]
    : [];
  if (failed && messages.length === 0) {
    // The CLI's failure renderer owns this prefix; earlier stderr may be runtime warnings.
    const reason = /^\[openclaw\] Reason: (.*)$/mu.exec(stripAnsi(result.stderr))?.[1];
    const fallback = result.code === null ? "timed out" : `exited ${result.code}`;
    messages.push(reason || result.stderr.trim() || fallback);
  }
  const failedIds = failures.map((outcome) => outcome.pluginId);
  const retry = failed ? createPluginMaintenanceRetry("update", failedIds) : undefined;
  return {
    plugins,
    ...(retry ? { nextAction: retry.command } : {}),
    step: {
      step: "plugins",
      status: failed ? "failed" : "completed",
      startedAtMs,
      endedAtMs: Date.now(),
      ...(retry ? { failureFacts: [retry.fact] } : {}),
      ...(messages.length > 0 ? { detail: messages.join("\n") } : {}),
    },
  };
}

/** Runs one of the release's own `openclaw update` subcommands; its JSON is the last stdout line. */
async function runReleaseCommand(
  root: string,
  node: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  timeoutMs: number,
  killGraceMs?: number,
) {
  // The child is not a launcher child, whatever this process is.
  const childEnv = { ...env };
  delete childEnv.OPENCLAW_LAUNCHER_IPC;
  const runReleaseChildCommand =
    args[0] === "plugins-on-boot"
      ? (await import("../gateway/windows-boot-plugin-command.js")).runWindowsBootPluginCommand
      : runCommandWithTimeout;
  const result = await runReleaseChildCommand(
    [node, path.join(root, "openclaw.mjs"), "update", ...args],
    { cwd: root, baseEnv: childEnv, timeoutMs, killProcessTree: true, killGraceMs },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
  } catch {}
  return {
    code: result.termination === "exit" ? result.code : null,
    parsed,
    stderr: result.stderr.slice(-8192),
  };
}
