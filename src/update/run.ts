import fs from "node:fs/promises";
import path from "node:path";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
// One update, as the running release does it: admit, resolve, preflight, prepare, check with
// the new code, publish a pending trial. Everything after that belongs to the launcher (the
// switch and its trial) and to the new build (migration at boot, `ready`).
import { PLUGIN_CAPABILITY_CONSENT_REQUIRED } from "../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import {
  assertGlobalUpdateOwner,
  requestUpdateDowngradeConfirmation,
  assertMacosGitForUnownedCheckout,
  ensureGitCheckout,
  resolveGitInstallDir,
  UpdatePreMutationError,
} from "../cli/update-cli/shared.js";
import type { PostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import { mutateConfigFileWithRetry } from "../config/mutate.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { gitCommandArgv } from "../infra/git-exec.js";
import { npmBesideNode, resolveNpmCommand } from "../infra/npm-command.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { resolveUpdateInstallKind } from "../infra/update-check.js";
import {
  resolveDevUpdateTargetRevision,
  type DevUpdateTarget,
} from "../infra/update-dev-target.js";
import { resolveGitReleaseCheckout } from "../infra/update-git-metadata.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { isPackageTargetAlreadyCurrent } from "../infra/update-global.js";
import type { UpdateInstallKind } from "../infra/update-install-kind.js";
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
import { isFailedUpdateStep } from "../infra/update-run-step.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
} from "../infra/update-run-write.async.js";
import { describeUnsupportedGit } from "../infra/update-runner-git-commands.js";
import {
  getImplicitGitDowngrade,
  publishGitTagUpdates,
} from "../infra/update-runner-git-target.js";
import { releaseGitCandidateTransferKeep } from "../infra/update-runner-git-transfer.js";
import type { RunStepOptions } from "../infra/update-runner-types.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { parsePackageOpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { attachLauncher, markForwarding } from "./attach-launcher.js";
import type { checkRelease } from "./check-release.js";
import {
  checkUpdateInstallationSlot,
  gitPinDowngradeRisk,
  resolveServingBuild,
  readGitUpdateInstallation,
  detectUpdateInstall,
  isNodeOnlyUpdateInstallation,
  resolveInstalledPackageFrontend,
} from "./installation-identity.js";
import { canWriteUpdatePackage } from "./package-write-access.js";
import { checkNodeNpm, preflight } from "./preflight.js";
import { prepareGit, type PrepareResult } from "./prepare-git.js";
import { preparePackage } from "./prepare-package.js";
import {
  assertServingReleaseSettled,
  captureServingRelease,
  PENDING_RELEASE_RESTART_GUIDANCE,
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
  TrialPublicationError,
} from "./store.js";
import {
  gitTargetIsCurrent,
  gitTargetSupportsReleaseUpdates,
  resolveTarget,
  resolveTargetKind,
  type UpdateTarget,
} from "./target.js";

/** Preparation budget; an overrun keeps custody until its owner releases or exits. */
export const PREPARE_DEADLINE_MS = 45 * 60_000;

export type UpdateChannelExpectation = { value: UpdateChannel | undefined };
export type UpdateChannelChange = { previous: UpdateChannel | undefined; written: UpdateChannel };

export async function writeUpdateChannel(
  channel: UpdateChannel,
  expected?: UpdateChannelExpectation,
): Promise<UpdateChannelChange> {
  const { result } = await mutateConfigFileWithRetry({
    base: "source",
    afterWrite: { mode: "auto" },
    mutate: (next) => {
      const previousChannel = next.update?.channel;
      if (expected && previousChannel !== expected.value) {
        throw new UpdatePreMutationError(
          "update-failed",
          "The saved update channel changed during Gateway fallback. No release was prepared. Retry openclaw update with the intended channel.",
        );
      }
      next.update = { ...next.update, channel };
      return previousChannel;
    },
  });
  return { previous: result, written: channel };
}

class SupersededUpdateChannel extends Error {}

/** Undo only this attempt's channel value; a later writer keeps its choice and bytes. */
export async function restoreUpdateChannel(
  change: UpdateChannelChange,
): Promise<{ result: boolean }> {
  try {
    await mutateConfigFileWithRetry({
      base: "source",
      afterWrite: { mode: "auto" },
      mutate: (next) => {
        if (next.update?.channel !== change.written) {
          // Returning a value still commits the draft; abort before the config writer runs.
          throw new SupersededUpdateChannel();
        }
        next.update = { ...next.update, channel: change.previous };
      },
    });
    return { result: true };
  } catch (error) {
    if (!(error instanceof SupersededUpdateChannel)) {
      throw error;
    }
    return { result: false };
  }
}

export type UpdateRunOutcome =
  | {
      status: "pending";
      record?: UpdateRunRecord;
      channelChange?: UpdateChannelChange;
    }
  | {
      status: "current";
      version: string;
      pluginsChanged: boolean;
      restartRequired: boolean;
      restartDeferred?: string;
    }
  | { status: "failed"; reason: string; message: string; record: UpdateRunRecord };

/**
 * Prepares and publishes the next release for `runId`. The caller restarts the Gateway when
 * this returns "pending"; the launcher then switches on its next child start.
 */
export async function prepareUpdate(params: {
  runId: string;
  runningRoot: string;
  /** The source classification captured by the caller before admission. */
  admittedInstallKind: UpdateInstallKind;
  runningVersion: string;
  channel: UpdateChannel;
  tag?: string;
  gitPin?: { tag: string; yes?: boolean; json: boolean };
  /** The CLI's explicit channel, distinct from the effective saved/default channel above. */
  requestedChannel?: UpdateChannel;
  /** A restored RPC preference must still belong to this local fallback at the final write. */
  expectedChannel?: UpdateChannelExpectation;
  sha?: string;
  /** The installer switches to its first Git release using the existing dev candidate walk. */
  firstDevSwitch?: { devTarget?: DevUpdateTarget; reapplyLocalOverrides?: boolean };
  node?: string;
  env?: NodeJS.ProcessEnv;
  /** The operator's overall budget (`--timeout`); without it, the default preparation deadline. */
  timeoutMs?: number;
  /** `--accept-capabilities`: plugin maintenance may accept widened plugin capabilities. */
  acceptCapabilities?: boolean;
}): Promise<UpdateRunOutcome> {
  const timeoutMs = params.timeoutMs ?? PREPARE_DEADLINE_MS;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const env = params.env ?? process.env;
  const prefix = resolvePrefix(env);
  const node = params.node ?? process.execPath;
  const recordStep = (step: UpdateRunStep) => recordUpdateRunStepAsync(params.runId, step, { env });
  const recordPhase = (phase: UpdateRunPhase, patch: UpdateRunPhasePatch = {}) =>
    recordUpdateRunPhaseAsync(params.runId, phase, patch, { env });
  const finishRun = (result: FinishUpdateRunInput) =>
    finishUpdateRunAsync(params.runId, result, { env });
  let serving: ServingRelease;
  let undoChannel: UpdateChannelChange | undefined;
  const fail = async (
    initialReason: string,
    initialMessage: string,
    initialOutput?: string,
  ): Promise<UpdateRunOutcome> => {
    let reason = initialReason;
    let message = initialMessage;
    let output = initialOutput;
    // Settle this attempt's preference before its one terminal record; a later finish is ignored.
    if (undoChannel) {
      const change = undoChannel;
      undoChannel = undefined;
      try {
        await restoreUpdateChannel(change);
      } catch (error) {
        output = `${output ?? message}\nChannel restoration failed: ${formatErrorMessage(error)}`;
        reason = "update-failed";
        message =
          "The update failed and the saved update channel could not be restored. Check the saved update channel and run openclaw update status before retrying.";
      }
    }
    try {
      await releaseTagKeep();
    } catch (error) {
      cleanupUncertain = true;
      output = `${output ?? message}\nGit object cleanup failed: ${formatErrorMessage(error)}`;
      reason = "update-failed";
      message =
        "The update failed and retained Git object cleanup could not be confirmed. Check update status and repository storage before retrying.";
    }
    // The ledger bounds detail from the head; preserve the command's final error first.
    const detail = output
      ? sliceUtf16Safe(stripAnsi(output).trim(), -UPDATE_RUN_TEXT_LIMIT)
      : undefined;
    const record = await finishRun({
      status:
        reason === "cancelled" || reason === "downgrade-confirmation-required"
          ? "skipped"
          : "failed",
      reason,
      nextAction: message,
      ...(detail ? { diagnostics: { failure: { step: "outcome", detail } } } : {}),
    });
    return { status: "failed", reason, message, record };
  };
  const timedOut = () =>
    fail("timeout", "The update timed out before staging the release. Run the update again.");
  const noTarget = (error: unknown) =>
    error instanceof UpdatePreMutationError
      ? fail(error.reason, error.message)
      : fail("no-target", `No update target: ${formatErrorMessage(error)}`);
  let staging: Awaited<ReturnType<typeof allocateStaging>> | undefined;
  let releaseRoot: string | undefined;
  let gitCheckout: string | undefined;
  let trialPublished = false;
  let retainedGitTarget: Extract<UpdateTarget, { kind: "git" }> | undefined;
  let cleanupUncertain = false;
  let tagKeepReleased = false;
  let successSettled = false;
  const tagCleanupWarning =
    "Release tag object retention could not be cleaned up. Check repository storage before retrying.";
  const tagTransferStep = (root: string): RunStepOptions => ({
    name: "git-release-tags",
    argv: ["git"],
    cwd: root,
    runCommand: (argv, options) =>
      runCommandWithTimeout(argv, { ...options, killProcessTree: true }),
    timeoutMs: remainingMs(),
    stepIndex: 0,
    totalSteps: 1,
    progress: {
      onStepComplete: async (step) => {
        if (step.advisory || isFailedUpdateStep(step)) {
          console.warn(tagCleanupWarning);
        }
      },
    },
  });
  const releaseTagKeep = async () => {
    const target = retainedGitTarget;
    if (!target?.tagRefresh || cleanupUncertain || tagKeepReleased) {
      return;
    }
    await releaseGitCandidateTransferKeep({
      keep: target.tagRefresh.keep,
      target: tagTransferStep(target.checkout),
      probeTimeoutMs: remainingMs(),
    });
    tagKeepReleased = true;
  };
  const publishAcceptedTags = async () => {
    const target = retainedGitTarget;
    if (!target?.tagRefresh) {
      return;
    }
    try {
      await publishGitTagUpdates({
        root: target.checkout,
        updates: target.tagRefresh.updates,
        runCommand: tagTransferStep(target.checkout).runCommand,
        timeoutMs: remainingMs(),
      });
    } catch (error) {
      cleanupUncertain ||= hasCommandProcessCleanupError(error);
      // Core success is already durable; metadata maintenance cannot roll it back.
      console.warn(
        "The release is ready, but its accepted Git tags could not be refreshed. Another Git operation may have changed them; inspect the repository before retrying.",
      );
    }
  };
  try {
    const lock = await acquireUpdateLock({ runId: params.runId, deadlineMs: timeoutMs }, prefix);
    if (!lock.acquired) {
      return await fail("update-running", `Update ${lock.lock.runId} is already running.`);
    }
    try {
      const trial = await readTrial(prefix);
      assertServingReleaseSettled(trial);
      // No Gateway has started a pending trial; publishing this update supersedes it and its run.
      const superseded = trial?.phase === "pending" ? trial.runId : undefined;
      const admittedRoot = await fs.realpath(params.runningRoot);
      await checkUpdateInstallationSlot(admittedRoot, env);
      await assertUpdateRecoveryAdmission({ env });
      const pin = params.gitPin;
      let target: UpdateTarget | undefined;
      let owner: Awaited<ReturnType<typeof readGitUpdateInstallation>>;
      if (pin) {
        try {
          target = await resolveTarget({
            kind: "git",
            channel: params.channel,
            checkout: admittedRoot,
            tag: pin.tag,
            timeoutMs: remainingMs(),
          });
        } catch (error) {
          return await noTarget(error);
        }
      }
      // A later best-effort install probe cannot discard an admitted Git serving owner.
      if (
        !params.firstDevSwitch &&
        (target?.kind === "git" || params.admittedInstallKind === "git")
      ) {
        const controller = new AbortController();
        const expired = new Error("Update installation inspection timed out.");
        const cancelDeadline = scheduleAbsoluteDeadline(deadline, () => controller.abort(expired));
        const remainingInspectionMs = () => {
          if (Date.now() >= deadline) {
            controller.abort(expired);
          }
          controller.signal.throwIfAborted();
          return remainingMs();
        };
        try {
          owner = await readGitUpdateInstallation(
            admittedRoot,
            env,
            remainingInspectionMs,
            controller.signal,
          );
        } catch (error) {
          if (controller.signal.aborted && !hasCommandProcessCleanupError(error)) {
            return await timedOut();
          }
          throw error;
        } finally {
          cancelDeadline();
        }
      }
      if (pin) {
        const version = owner ? owner.version : params.runningVersion;
        if (!pin.yes && gitPinDowngradeRisk(version, target!.version) !== false) {
          const controller = new AbortController();
          const cancelDeadline = scheduleAbsoluteDeadline(deadline, () => controller.abort());
          const decision = await requestUpdateDowngradeConfirmation({
            json: pin.json,
            currentVersion: version ?? "an unknown Gateway version",
            targetVersion: target!.version,
            tag: pin.tag,
            signal: controller.signal,
          }).finally(cancelDeadline);
          if (controller.signal.aborted || Date.now() >= deadline) {
            return await timedOut();
          }
          if (decision === "cancelled") {
            return await fail("cancelled", "Update cancelled.");
          }
          if (decision !== "confirmed") {
            return await fail(
              "downgrade-confirmation-required",
              "Run the update interactively or use --yes to confirm the possible downgrade.",
            );
          }
        }
      }
      serving = await captureServingRelease({
        runningRoot: owner?.root ?? admittedRoot,
        // Capture keeps artifact metadata separate from the nullable live version below.
        runningVersion: params.runningVersion,
        prefix,
        trial: superseded ? null : trial,
        env,
      });
      const servingVersion = owner ? owner.version : serving.version;
      const { knownBuild, sha: servingSha } = resolveServingBuild(owner, {
        selection: serving.selection
          ? {
              root: serving.root,
              version: serving.version,
              sha: serving.sha,
              buildId: serving.selection.capture.release.build,
            }
          : undefined,
        loadedSha: serving.sha,
      });
      const runningRoot = serving.root;
      if (owner || serving.selection) {
        await recordPhase("requested", {
          before: {
            version: servingVersion,
            sha: servingSha,
            buildId: knownBuild ? serving.selection?.capture.release.build : undefined,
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
            excludeRunIds: superseded ? [params.runId, superseded] : [params.runId],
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
      // Already current: plugins are still maintained, by the running core; the caller restarts
      // a running Gateway only when they changed.
      const current = async (version: string): Promise<UpdateRunOutcome> => {
        await verifyServingRelease(serving);
        const { plugins, step } = await runPluginMaintenance({
          root: serving.root,
          node,
          env,
          channel: params.channel,
          timeoutMs: remainingMs(),
          acceptCapabilities: params.acceptCapabilities,
        });
        await recordStep(step);
        const pluginsChanged = plugins?.changed === true;
        // A plugin restart must not activate the trial already pending under this lock.
        // Publication after this decision is a separate restart-lifetime race (#219025).
        const restartDeferred =
          pluginsChanged && trial?.phase === "pending"
            ? `Plugin changes are ready, but their restart was deferred to preserve a pending release. ${PENDING_RELEASE_RESTART_GUIDANCE}`
            : undefined;
        await finishRun({
          status: "skipped",
          reason: "already-current",
          ...(restartDeferred ? { nextAction: restartDeferred } : {}),
        });
        successSettled = true;
        undoChannel = undefined;
        await publishAcceptedTags();
        return {
          status: "current",
          version,
          pluginsChanged,
          restartRequired: pluginsChanged && trial?.phase !== "pending",
          ...(restartDeferred ? { restartDeferred } : {}),
        };
      };
      const missingGit = await describeUnavailableMacosSystemGit(runCommandWithTimeout, {
        timeoutMs: Math.min(10_000, remainingMs()),
      });
      const install = missingGit
        ? ({ kind: "package" } as const)
        : params.admittedInstallKind === "git"
          ? {
              kind: "git" as const,
              checkout: await resolveGitReleaseCheckout(runningRoot, admittedRoot, remainingMs()),
            }
          : await detectUpdateInstall(runningRoot);
      if (params.admittedInstallKind === "git" && install.kind !== "git") {
        return await fail(
          missingGit ? "git-version-unsupported" : "installation-mismatch",
          missingGit ??
            "The serving Git installation could not be verified. Retry the update from the intended checkout.",
        );
      }
      const targetKind = resolveTargetKind(install.kind, params.requestedChannel);
      const residentPackage = install.kind === "package" && (await hasReleaseUpdateOwner(env));
      if (
        install.kind === "package" &&
        !residentPackage &&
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
        if (error instanceof UpdatePreMutationError) {
          return await fail(error.reason, error.message);
        }
        throw error;
      }
      const nodeNpm =
        isBunRuntime(node) || (node === process.execPath && process.versions.bun)
          ? undefined
          : npmBesideNode(node);
      if (targetKind === "package" && !params.firstDevSwitch && nodeNpm) {
        const refusal = await checkNodeNpm(nodeNpm, env, Math.min(10_000, remainingMs()));
        if (refusal) {
          return await fail("missing-tool", refusal.message, refusal.detail);
        }
      }
      const releases = path.join(prefix, "releases");
      const globalPackage =
        targetKind === "package" && !runningRoot.startsWith(releases + path.sep);
      const firstSwitch = params.firstDevSwitch;
      if (firstSwitch) {
        // After rollback the failed target is not the installation serving the slot.
        const servingPackage =
          residentPackage && serving.selection
            ? trial &&
              runningRoot === admittedRoot &&
              (await resolveUpdateInstallKind(runningRoot, { timeoutMs: remainingMs() })) ===
                "package"
            : globalPackage;
        if (
          !servingPackage ||
          params.channel !== "dev" ||
          params.tag !== undefined ||
          params.sha !== undefined
        ) {
          return await fail(
            "installation-mismatch",
            "This package-to-Git switch does not match the serving installation. Run the update from the selected installation without a package tag or Git SHA.",
          );
        }
      }
      const frontend = params.tag?.startsWith("file:")
        ? await resolveInstalledPackageFrontend(path.resolve(params.tag.slice(5)))
        : undefined;
      if (params.requestedChannel) {
        if (Date.now() >= deadline) {
          return await timedOut();
        }
        // Capture the source value in the same mutation that changes it, under the
        // preparation lock. Failed local preparation restores this value before release.
        undoChannel = await writeUpdateChannel(params.requestedChannel, params.expectedChannel);
      }
      if (Date.now() >= deadline) {
        return await timedOut();
      }
      staging = await allocateStaging({}, prefix);
      if (firstSwitch) {
        const unsupported = await describeUnsupportedGit(runCommandWithTimeout, {
          timeoutMs: Math.min(10_000, remainingMs()),
        });
        if (unsupported) {
          return await fail("git-version-unsupported", unsupported);
        }
        const clone = await ensureGitCheckout({
          dir: resolveGitInstallDir(),
          timeoutMs: remainingMs(),
        });
        if (clone.step && clone.step.exitCode !== 0) {
          return await fail("git-clone-failed", clone.step.stderrTail || "Git clone failed.");
        }
        gitCheckout = clone.checkoutDir;
      } else if (targetKind === "git" && install.kind === "git") {
        gitCheckout = install.checkout;
      }
      try {
        target ??= await resolveTarget({
          kind: firstSwitch ? "git" : targetKind,
          channel: params.channel,
          checkout: gitCheckout,
          tag: params.tag,
          sha:
            params.sha ??
            (firstSwitch?.devTarget && resolveDevUpdateTargetRevision(firstSwitch.devTarget)),
          timeoutMs: remainingMs(),
          staging: staging.path,
          onReplaySkipped: async (detail) => {
            await recordStep({ step: "prepare:local-replay", status: "completed", detail });
          },
        });
      } catch (error) {
        return await noTarget(error);
      }
      if (target.kind === "git" && target.tagRefresh) {
        retainedGitTarget = target;
      }
      await recordPhase("staging", {
        target: {
          kind: target.kind,
          version: target.version,
          ...(target.kind === "git" ? { sha: target.sha } : {}),
        },
      });
      if (
        target.kind === "package" &&
        install.kind === "package" &&
        isPackageTargetAlreadyCurrent({
          currentVersion: servingVersion,
          targetVersion: target.version,
          target: target.spec,
        })
      ) {
        return await current(target.version);
      }
      // The serving build decides, not the checkout HEAD: a pull without a rebuild still runs the
      // old code. An unknown build commit prepares a release.
      if (
        !firstSwitch &&
        target.kind === "git" &&
        (await gitTargetIsCurrent(target, servingSha, remainingMs()))
      ) {
        return await current(target.version);
      }
      const downgrade =
        target.kind === "git"
          ? getImplicitGitDowngrade({
              channel: params.channel,
              explicit: Boolean(params.gitPin || params.tag || params.sha),
              currentVersion: servingVersion,
              selectedVersion: serving.selection ? serving.version : undefined,
              target,
            })
          : undefined;
      if (downgrade) {
        return await fail(downgrade.reason, downgrade.message);
      }
      // Keep the final check: access can change after campaign admission.
      if (!(await canWriteUpdatePackage(runningRoot, install.kind, env))) {
        return await fail(
          "package-not-writable",
          `The global package at ${runningRoot} is not writable. Run the update as the user that owns it${process.platform !== "win32" ? ", or, if OpenClaw runs as a system service, run: sudo openclaw update" : "."}`,
        );
      }
      const checked = await preflight({
        target,
        runningRoot,
        prefix,
        node,
        env,
        checkoutToCheck: firstSwitch && target.kind === "git" ? target.checkout : undefined,
      });
      if (!checked.ok) {
        return await fail(checked.reason, checked.message);
      }
      if (target.kind === "git") {
        const supported = await gitTargetSupportsReleaseUpdates(
          target.checkout,
          target.sha,
          remainingMs(),
        ).catch((error: unknown) => {
          if (hasCommandProcessCleanupError(error)) {
            throw error;
          }
          return undefined;
        });
        if (supported === undefined) {
          return await fail(
            "git-target-lookup-failed",
            "Git could not read the selected version to check whether it supports updates. The current version is still running. Check that your checkout is complete, then retry the update.",
          );
        }
        if (!supported) {
          return await fail(
            "release-updates-unsupported",
            `This commit predates release updates. In your OpenClaw Git checkout, run: git checkout ${target.sha} && pnpm install --frozen-lockfile && pnpm build && pnpm ui:build. The current version is still running.`,
          );
        }
      }
      const onStep = async (name: string, status: "in_progress" | "completed") => {
        await recordStep({
          step: `prepare:${name}`,
          status,
          ...(status === "in_progress" ? { startedAtMs: Date.now() } : { endedAtMs: Date.now() }),
        });
      };
      const prepared: PrepareResult =
        target.kind === "git"
          ? await prepareGit({
              checkout: target.checkout,
              runningRoot,
              sha: target.sha,
              replayedRoot: target.replayedRoot,
              staging: staging.path,
              node,
              timeoutMs: remainingMs(),
              onStep,
            })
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
          firstSwitch
            ? `The dev build at ${target.kind === "git" ? target.sha.slice(0, 12) : target.version} could not be built. Nothing changed and the current version is still running. Run \`openclaw update --channel dev\` again after the next dev commit, or stay on your current channel with \`openclaw update\`.`
            : "The new version could not be built. The current version is still running.",
          prepared.stderrTail,
        );
      }
      if (firstSwitch?.reapplyLocalOverrides) {
        const { captureLocalPackageOverrides, applyLocalPackageOverrides } =
          await import("../infra/package-local-overrides.js");
        const plan = await captureLocalPackageOverrides({ packageRoot: serving.root, env });
        const replay = await applyLocalPackageOverrides({
          packageRoot: prepared.releaseRoot,
          plan,
          reapply: true,
          builtWorktree: true,
        });
        const detail = [
          ...(replay.recoveryDir ? [`Recovery bundle: ${replay.recoveryDir}`] : []),
          ...(replay.status === "applied"
            ? [`Local changes reapplied: ${replay.applied}.`]
            : replay.warnings),
          ...(replay.conflicts[0] ? [`File not reapplied: ${replay.conflicts[0].path}.`] : []),
        ].join(" ");
        if (replay.status === "error") {
          return await fail("local-overrides-failed", detail);
        }
        await recordStep({
          step: "local-overrides",
          status: replay.warnings.length ? "failed" : "completed",
          detail: detail || "No local changes to reapply.",
        });
      }
      // An explicit artifact can be rebuilt at the same version: only the same known build
      // identity is current. Missing identity is not equality.
      if (
        target.kind === "package" &&
        install.kind === "package" &&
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
      releaseRoot = staging ? await publishStaging(staging) : prepared.releaseRoot;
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
      const forwardingRoots = target.kind === "git" ? [target.checkout] : [];
      if (params.admittedInstallKind === "git") {
        forwardingRoots.push(admittedRoot);
      }
      const { launcher, previous } = await attachLauncher({
        prefix,
        runningRoot,
        forwardingRoots,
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
      if (servingVersion && (compareSemverStrings(servingVersion, prepared.version) ?? 0) > 0) {
        const schemas = parsePackageOpenClawSchemaVersions(
          JSON.parse(await fs.readFile(path.join(releaseRoot, "package.json"), "utf8")),
        );
        if (
          !schemas ||
          (knownBuild &&
            serving.schemas &&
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
            detail: `The npm entry attachment to the resident launcher could not be confirmed: ${formatErrorMessage(error)}. Check openclaw update status before retrying.`,
          });
        }
      }
      const record = await recordPhase("activating", {
        after: {
          version: prepared.version,
          ...(firstSwitch && target.kind === "git" ? { sha: target.sha } : {}),
          ...(prepared.buildId ? { buildId: prepared.buildId } : {}),
        },
      });
      await verifyServingRelease(serving);
      const trialTarget = path.relative(prefix, releaseRoot);
      let publicationWarning: TrialPublicationError | undefined;
      try {
        await createTrialPending(
          {
            runId: params.runId,
            target: trialTarget,
            previous,
            version: prepared.version,
            buildId: prepared.buildId,
            ...(params.acceptCapabilities !== undefined
              ? { acceptCapabilities: params.acceptCapabilities }
              : {}),
          },
          prefix,
        );
      } catch (error) {
        if (!(error instanceof TrialPublicationError)) {
          throw error;
        }
        publicationWarning = error;
      }
      // Only the trial writer can report publication; never infer it from a later file read.
      trialPublished = true;
      successSettled = true;
      const channelChange = undoChannel;
      undoChannel = undefined;
      await publishAcceptedTags();
      if (publicationWarning) {
        console.warn(
          `${publicationWarning.message} ${formatErrorMessage(publicationWarning.cause)}`,
        );
      }
      // An app-published trial has no ledger run to retire.
      if (superseded && (await getUpdateRunAsync(superseded, { env }))?.status === "running") {
        await finishUpdateRunAsync(
          superseded,
          { status: "failed", reason: "interrupted" },
          { env },
        );
      }
      // Return the pre-publication snapshot: a newly started target may already have
      // migrated the database beyond this CLI's reader floor.
      return {
        status: "pending",
        record,
        ...(channelChange ? { channelChange } : {}),
      };
    } catch (error) {
      cleanupUncertain ||= hasCommandProcessCleanupError(error);
      if (error instanceof UpdatePreMutationError) {
        return await fail(error.reason, error.message);
      }
      return await fail(
        "update-failed",
        "The update could not be completed. Check update status before retrying.",
        sliceUtf16Safe(formatUncaughtError(error), 0, UPDATE_RUN_TEXT_LIMIT),
      );
    } finally {
      if (successSettled) {
        try {
          await releaseTagKeep();
        } catch {
          console.warn(tagCleanupWarning);
        }
      }
      const abandonedRoot = staging?.releaseRoot ?? releaseRoot;
      // Trial publication can succeed before its directory sync reports an error.
      // An unresolved child may still use both its candidate files and retained pack.
      if (
        !cleanupUncertain &&
        !trialPublished &&
        abandonedRoot &&
        (!releaseRoot || (await readTrial(prefix))?.target !== path.relative(prefix, releaseRoot))
      ) {
        if (gitCheckout) {
          // Retire Git's registration before deleting a candidate without a pending trial.
          await runCommandWithTimeout(
            gitCommandArgv(gitCheckout, ["worktree", "remove", "--force", abandonedRoot]),
            { timeoutMs: 30_000, killProcessTree: true },
          ).catch(() => undefined);
        }
        await fs
          .rm(staging?.path ?? path.dirname(abandonedRoot), { recursive: true, force: true })
          .catch(() => undefined);
      }
      await lock.release().catch(() => undefined);
    }
  } catch (error) {
    return await fail(
      "update-failed",
      "The update could not be completed. Check update status before retrying.",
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
  const failedIds = failures.map((outcome) => outcome.pluginId);
  // The retry advice already says what a consent-only failure needs.
  const consentOnly =
    failures.length > 0 &&
    failures.every((outcome) => outcome.code === PLUGIN_CAPABILITY_CONSENT_REQUIRED);
  const messages = plugins
    ? [
        ...(plugins.warnings ?? []).flatMap((warning) =>
          warning.pluginId && failedIds.includes(warning.pluginId)
            ? []
            : warning.reason === "plugin-operator-managed"
              ? [`${warning.pluginId} is loaded from plugins.load.paths and was not updated.`]
              : [warning.message],
        ),
        ...plugins.sync.warnings,
        ...plugins.sync.errors,
        ...(consentOnly ? [] : failures.map((outcome) => outcome.message)),
        ...(plugins.reason ? [plugins.reason] : []),
      ]
    : [];
  if (failed && !consentOnly && messages.length === 0) {
    // The CLI's failure renderer owns this prefix; earlier stderr may be runtime warnings.
    const reason = /^\[openclaw\] Reason: (.*)$/mu.exec(stripAnsi(result.stderr))?.[1];
    const fallback = result.code === null ? "timed out" : `exited ${result.code}`;
    messages.push(reason || result.stderr.trim() || fallback);
  }
  const retry = failed ? createPluginMaintenanceRetry("update", failedIds, consentOnly) : undefined;
  return {
    plugins,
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
