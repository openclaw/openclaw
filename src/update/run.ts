import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import {
  assertGlobalUpdateOwner,
  requestUpdateDowngradeConfirmation,
  assertMacosGitForUnownedCheckout,
  ensureGitCheckout,
  resolveGitInstallDir,
  UpdatePreMutationError,
} from "../cli/update-cli/shared.js";
import { mutateConfigFileWithRetry } from "../config/mutate.js";
import type { SystemdLauncherDropIn } from "../daemon/systemd-launcher-drop-in.js";
import { formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { gitCommandArgv } from "../infra/git-exec.js";
import { resolveNodeNpm } from "../infra/node-npm.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { resolveUpdateInstallKind } from "../infra/update-check.js";
import {
  resolveDevUpdateTargetRevision,
  type DevUpdateTarget,
} from "../infra/update-dev-target.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { isPackageTargetAlreadyCurrent, resolveGlobalInstallSpec } from "../infra/update-global.js";
import { describeUnavailableMacosSystemGit } from "../infra/update-macos-git.js";
import { UPDATE_RUN_DIAGNOSTIC_LIMIT, UPDATE_RUN_TEXT_LIMIT } from "../infra/update-run-limits.js";
import type { UpdateRunPhasePatch } from "../infra/update-run-mutation.types.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import type {
  FinishUpdateRunInput,
  UpdateRunPhase,
  UpdateRunRecord,
  UpdateRunStep,
} from "../infra/update-run-record.js";
import { assertUpdateRecoveryAdmission } from "../infra/update-run-recovery-admission.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
  reportReleaseCleanup,
} from "../infra/update-run-write.async.js";
import { describeUnsupportedGit } from "../infra/update-runner-git-commands.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { attachLauncher, markForwarding } from "./attach-launcher.js";
import {
  checkUpdateInstallationSlot,
  gitPinDowngradeRisk,
  readGitPinInstallation,
  detectUpdateInstall,
  isNodeOnlyUpdateInstallation,
  resolveInstalledPackageFrontend,
} from "./installation-identity.js";
import { canWriteUpdatePackage } from "./package-write-access.js";
import { checkGatewayReleasePin, checkNodeNpm, preflight, runsOnBun } from "./preflight.js";
import { prepareGit, type PrepareResult } from "./prepare-git.js";
import { preparePackage } from "./prepare-package.js";
import { runCheckRelease, runPluginMaintenance } from "./release-commands.js";
import {
  captureServingRelease,
  readReleaseSchemas,
  verifyServingRelease,
  type ServingRelease,
} from "./serving-release.js";
import {
  acquireUpdateLock,
  allocateStaging,
  collectReleases,
  createTrialPending,
  hasReleaseUpdateOwner,
  publishStaging,
  readTrial,
  removeTrial,
  resolvePrefix,
  type Trial,
} from "./store.js";
import {
  gitTargetIsCurrent,
  gitTargetSupportsReleaseUpdates,
  resolveTarget,
  resolveTargetKind,
  type UpdateTarget,
} from "./target.js";

export const PREPARE_DEADLINE_MS = 45 * 60_000;

export function writeUpdateChannel(channel: UpdateChannel | undefined) {
  return mutateConfigFileWithRetry({
    base: "source",
    afterWrite: { mode: "auto" },
    mutate: (next) => {
      next.update = { ...next.update, channel };
    },
  });
}

export type UpdateRunOutcome =
  | { status: "pending"; record?: UpdateRunRecord }
  | { status: "current"; version: string; pluginsChanged: boolean }
  | { status: "failed"; reason: string; message: string; record: UpdateRunRecord };

export async function prepareUpdate(params: {
  runId: string;
  runningRoot: string;
  runningVersion: string;
  channel: UpdateChannel;
  tag?: string;
  launcherDropIn?: SystemdLauncherDropIn;
  expectedTargetVersion?: string;
  gitPin?: { ref: string; yes?: boolean; json: boolean; previousChannel?: UpdateChannel };
  requestedChannel?: UpdateChannel;
  sha?: string;
  firstDevSwitch?: { devTarget?: DevUpdateTarget; reapplyLocalOverrides?: boolean };
  node?: string;
  restart?: boolean;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  acceptCapabilities?: boolean;
  onProgress?: (record: UpdateRunRecord) => void;
  signal?: AbortSignal;
}): Promise<UpdateRunOutcome> {
  const timeoutMs = params.timeoutMs ?? PREPARE_DEADLINE_MS;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const probeOptions = () => ({ timeoutMs: Math.min(10_000, remainingMs()) });
  const { channel, sha } = params;
  const { env = process.env, tag, requestedChannel } = params;
  const prefix = resolvePrefix(env);
  const node = params.launcherDropIn?.node ?? params.node ?? process.execPath;
  const recordStep = (step: UpdateRunStep) =>
    recordUpdateRunStepAsync(params.runId, step, { env }).then((r) => r && params.onProgress?.(r));
  const recordPhase = (phase: UpdateRunPhase, patch: UpdateRunPhasePatch = {}) =>
    recordUpdateRunPhaseAsync(params.runId, phase, patch, { env }).then((record) => {
      params.onProgress?.(record);
      return record;
    });
  const finishRun = (result: FinishUpdateRunInput) =>
    finishUpdateRunAsync(params.runId, result, { env });
  let serving: ServingRelease;
  let undoPinChannel = false;
  let supersededTrial: Trial | undefined;
  const interrupted: FinishUpdateRunInput = { status: "failed", reason: "interrupted" };
  const interruptSuperseded = async (runId: string) => {
    if ((await getUpdateRunAsync(runId, { env }))?.status === "running") {
      await finishUpdateRunAsync(runId, interrupted, { env });
    }
  };
  const maintainPlugins = async (root: string) => {
    const { plugins, step } = await runPluginMaintenance({
      root,
      node,
      env,
      channel,
      timeoutMs: remainingMs(),
      acceptCapabilities: params.acceptCapabilities,
    });
    await recordStep(step);
    return plugins?.changed === true;
  };
  const current = async (version: string): Promise<UpdateRunOutcome> => {
    await verifyServingRelease(serving);
    if (supersededTrial && isDeepStrictEqual(await readTrial(prefix), supersededTrial)) {
      await interruptSuperseded(supersededTrial.runId);
      await removeTrial(prefix);
    }
    const pluginsChanged = await maintainPlugins(serving.root);
    params.signal?.throwIfAborted();
    await finishRun({ status: "skipped", reason: "already-current" });
    undoPinChannel = false;
    return { status: "current", version, pluginsChanged };
  };
  const fail = async (reason: string, message: string, output = "") => {
    const text = stripAnsi(output).trim();
    const cause = /^.{0,20}?\w{0,40}Error\b(?:.|\n(?!\s+at )){0,300}/mu.exec(text)?.[0] ?? "";
    const lead = text.slice(-UPDATE_RUN_TEXT_LIMIT).includes(cause) ? "" : `${cause}\n…\n`;
    const tail = sliceUtf16Safe(`\n${text}`, lead.length - UPDATE_RUN_TEXT_LIMIT - 1);
    const detail = lead + tail.replace(/^(?:[^\n]{0,200}\n|.)/su, "");
    const skipped = reason === "cancelled" || reason === "downgrade-confirmation-required";
    const record = await finishRun({
      status: skipped ? "skipped" : "failed",
      reason,
      nextAction: message,
      ...(detail ? { diagnostics: { failure: { step: "outcome", detail } } } : {}),
    });
    return { status: "failed" as const, reason, message, record };
  };
  const timedOut = () =>
    fail("timeout", "The update timed out before staging the release. Run the update again.");
  const resolveCandidate = (options: Parameters<typeof resolveTarget>[0]) =>
    resolveTarget(options).catch((error: unknown) => {
      throw error instanceof UpdatePreMutationError
        ? error
        : new UpdatePreMutationError("no-target", `No update target: ${formatErrorMessage(error)}`);
    });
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
      if (trial?.phase === "trial" || trial?.phase === "restoring") {
        return await fail(
          "update-running",
          "An earlier update has not finished. If the Gateway is stopped, start it to finish the pending update. If it is already starting, wait for it to finish, then update again.",
        );
      }
      supersededTrial = trial?.phase === "pending" ? trial : undefined;
      const superseded = supersededTrial?.runId;
      await checkUpdateInstallationSlot(params.runningRoot, env);
      await assertUpdateRecoveryAdmission({ env });
      const pin = params.gitPin;
      let target: UpdateTarget | undefined;
      let owner: Awaited<ReturnType<typeof readGitPinInstallation>>;
      if (pin) {
        target = await resolveCandidate({
          kind: "git",
          channel,
          checkout: params.runningRoot,
          ...(sha ? { sha } : { tag: pin.ref }),
          timeoutMs: remainingMs(),
        });
        owner = await readGitPinInstallation(params.runningRoot, env);
        const version = owner ? owner.version : params.runningVersion;
        if (!pin.yes && gitPinDowngradeRisk(version, target.version) !== false) {
          await recordPhase("requested", { before: { version } });
          const controller = new AbortController();
          const cancelDeadline = scheduleAbsoluteDeadline(deadline, () => controller.abort());
          const decision = await requestUpdateDowngradeConfirmation({
            json: pin.json,
            currentVersion: version ?? "an unknown Gateway version",
            targetVersion: target.version,
            tag: pin.ref,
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
        runningRoot: owner?.root ?? params.runningRoot,
        runningVersion: owner?.version ?? params.runningVersion,
        prefix,
        trial,
        env,
      });
      const servingVersion = owner ? owner.version : serving.version;
      const knownBuild =
        !owner ||
        (serving.selection && owner.root === serving.root && servingVersion === serving.version);
      const servingSha = knownBuild ? serving.sha : null;
      const runningRoot = serving.root;
      if (pin || serving.selection) {
        await recordPhase("requested", {
          before: {
            version: servingVersion,
            sha: servingSha,
            buildId: knownBuild ? serving.selection?.capture.release.build : undefined,
          },
        });
      }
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
          await finishUpdateRunAsync(run.runId, interrupted, { env });
        }
      }
      const missingGit = await describeUnavailableMacosSystemGit(
        runCommandWithTimeout,
        probeOptions(),
      );
      const install = missingGit
        ? ({ kind: "package" } as const)
        : await detectUpdateInstall(runningRoot);
      const packageInstall = install.kind === "package";
      const targetKind = params.launcherDropIn
        ? "package"
        : resolveTargetKind(install.kind, requestedChannel);
      const residentPackage = packageInstall && (await hasReleaseUpdateOwner(env));
      if (packageInstall && !residentPackage && (await isNodeOnlyUpdateInstallation(env))) {
        return await fail(
          "package-installer-owned",
          "No local Gateway can activate a release trial on this node-only installation. Nothing was staged. Rerun openclaw update to use its package installer.",
        );
      }
      const ownership = { root: runningRoot, installKind: install.kind, timeoutMs: remainingMs() };
      await assertGlobalUpdateOwner(ownership);
      if (missingGit) {
        await assertMacosGitForUnownedCheckout(ownership, { missingGit });
      }
      const nodeNpm = runsOnBun(node) ? undefined : resolveNodeNpm(node, env);
      if (targetKind === "package" && !params.firstDevSwitch && nodeNpm) {
        const refusal = await checkNodeNpm(nodeNpm, env, probeOptions().timeoutMs);
        if (refusal) {
          return await fail("missing-tool", refusal.message, refusal.detail);
        }
      }
      const releases = path.join(await fs.realpath(prefix), "releases") + path.sep;
      const globalPackage = targetKind === "package" && !runningRoot.startsWith(releases);
      const firstSwitch = params.firstDevSwitch;
      if (firstSwitch) {
        const servingPackage =
          residentPackage && serving.selection
            ? runningRoot === (await fs.realpath(params.runningRoot)) &&
              (await resolveUpdateInstallKind(runningRoot, { timeoutMs: remainingMs() })) ===
                "package"
            : globalPackage;
        if (!servingPackage || channel !== "dev" || tag !== undefined || sha !== undefined) {
          return await fail(
            "installation-mismatch",
            "This package-to-Git switch does not match the serving installation. Run the update from the selected installation without a package tag or Git SHA.",
          );
        }
      }
      const fileTag = tag?.startsWith("file:") ? path.resolve(tag.slice(5)) : undefined;
      const frontendRoot =
        fileTag && !params.launcherDropIn
          ? (await resolveInstalledPackageFrontend(fileTag))?.root
          : undefined;
      if (pin && requestedChannel && requestedChannel !== pin.previousChannel) {
        if (Date.now() >= deadline) {
          return await timedOut();
        }
        await writeUpdateChannel(requestedChannel);
        undoPinChannel = true;
      }
      if (pin && Date.now() >= deadline) {
        return await timedOut();
      }
      const keep = [runningRoot, params.runningRoot];
      const spec = resolveGlobalInstallSpec({ packageName: "openclaw", tag: tag ?? "latest", env });
      if (spec.startsWith("file:") || spec.startsWith(".") || path.isAbsolute(spec)) {
        keep.push(path.resolve(spec.replace(/^file:/u, "")));
      }
      const pinRefusal = await checkGatewayReleasePin(prefix, env);
      if (pinRefusal) {
        return await fail(pinRefusal.reason, pinRefusal.message);
      }
      const collected = await collectReleases(prefix, { env, keep, reclaimSurplus: true }).catch(
        (e: unknown) => ({ warnings: [`Release collection failed: ${formatErrorMessage(e)}`] }),
      );
      await reportReleaseCleanup(collected.warnings, params.runId, env);
      staging = await allocateStaging({}, prefix);
      if (firstSwitch) {
        const unsupported = await describeUnsupportedGit(runCommandWithTimeout, probeOptions());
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
      target ??= await resolveCandidate({
        kind: firstSwitch ? "git" : targetKind,
        channel,
        checkout: gitCheckout,
        tag,
        sha:
          sha ?? (firstSwitch?.devTarget && resolveDevUpdateTargetRevision(firstSwitch.devTarget)),
        timeoutMs: remainingMs(),
        staging: staging.path,
        npm: nodeNpm,
        onReplaySkipped: async (detail) => {
          await recordStep({ step: "prepare:local-replay", status: "completed", detail });
        },
      });
      if (params.expectedTargetVersion && target.version !== params.expectedTargetVersion) {
        return await fail(
          "update-target-version-changed",
          "The selected package version changed during the update. Rerun the update.",
        );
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
        packageInstall &&
        isPackageTargetAlreadyCurrent({
          currentVersion: serving.version,
          targetVersion: target.version,
          target: target.spec,
        })
      ) {
        return await current(target.version);
      }
      if (
        !firstSwitch &&
        target.kind === "git" &&
        !(pin && sha && (superseded || serving.selection?.sourceRollback)) &&
        (await gitTargetIsCurrent(target, servingSha, remainingMs()))
      ) {
        return await current(target.version);
      }
      if (!(await canWriteUpdatePackage(runningRoot, install.kind, env))) {
        return await fail(
          "package-not-writable",
          `The global package at ${runningRoot} is not writable. Run the update as the user that owns it${process.platform !== "win32" ? ", or, if OpenClaw runs as a system service, run: sudo openclaw update" : "."}`,
        );
      }
      const onStep = (name: string, status: UpdateRunStep["status"], detail?: string) => {
        const at = status === "in_progress" ? "startedAtMs" : "endedAtMs";
        const stamp = detail && status === "in_progress" ? {} : { [at]: Date.now() };
        return recordStep({ step: `prepare:${name}`, status, detail, ...stamp });
      };
      const checked = await preflight({
        target,
        runningRoot,
        prefix,
        node,
        env,
        onStep: onStep.bind(null, "databases"),
        checkoutToCheck: firstSwitch && target.kind === "git" ? target.checkout : undefined,
      });
      if (!checked.ok) {
        return await fail(checked.reason, checked.message);
      }
      await verifyServingRelease(serving, env);
      if (target.kind === "git") {
        const supported = await gitTargetSupportsReleaseUpdates(
          target.checkout,
          target.sha,
          remainingMs(),
        ).catch(() => undefined);
        if (supported === undefined) {
          return await fail(
            "git-target-lookup-failed",
            "Git could not read the selected version to check whether it supports updates. No new version was activated. Check that your checkout is complete, then retry the update.",
          );
        }
        if (!supported) {
          return await fail(
            "release-updates-unsupported",
            `This commit predates release updates. In your OpenClaw Git checkout, run: git checkout ${target.sha} && pnpm install --frozen-lockfile && pnpm build && pnpm ui:build. No new version was activated.`,
          );
        }
      }
      const build = { staging: staging.path, node, env, timeoutMs: remainingMs(), onStep };
      const prepared: PrepareResult =
        target.kind === "git"
          ? await prepareGit({
              ...build,
              checkout: target.checkout,
              runningRoot,
              sha: target.sha,
              replayedRoot: target.replayedRoot,
              nodeEngine: target.engines?.node,
            })
          : await preparePackage({
              ...build,
              spec: target.spec,
              archivePath: target.archivePath,
              npm: nodeNpm ? [nodeNpm.command] : resolveNpmCommand([]),
            });
      if (!prepared.ok) {
        params.signal?.throwIfAborted();
        return await fail(
          prepared.reason,
          firstSwitch
            ? `The dev build at ${target.kind === "git" ? target.sha.slice(0, 12) : target.version} could not be built. No new version was activated. Run \`openclaw update --channel dev\` again after the next dev commit, or stay on your current channel with \`openclaw update\`.`
            : "The new version could not be built. No new version was activated.",
          prepared.stderrTail,
        );
      }
      const buildId = (await readBuiltGatewayBuildId(prepared.releaseRoot)) ?? undefined;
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
      if (
        target.kind === "package" &&
        packageInstall &&
        buildId &&
        prepared.version === serving.version &&
        buildId === (await readBuiltGatewayBuildId(runningRoot))
      ) {
        return await current(prepared.version);
      }
      await recordPhase("validating");
      if (target.kind === "package") {
        const modules = await fs.readdir(path.join(prepared.releaseRoot, "dist"));
        if (
          !["check-release", "gateway-trial"].every((name) =>
            modules.some((file) => new RegExp(`^${name}(?:-[\\w-]+)?\\.m?js$`).test(file)),
          )
        ) {
          return await fail(
            "release-updates-unsupported",
            target.schemaVersions
              ? `This version predates release updates. To install it manually, run: npm i -g ${JSON.stringify(`openclaw@${target.version}`)}. No new version was activated.`
              : "This version predates release updates and does not say which databases it can read, so it may not start with your current data. No new version was activated. Before installing it manually, back up your data and read https://docs.openclaw.ai/cli/update/repair-and-recovery#downgrade.",
          );
        }
      }
      const checkStartedAtMs = Date.now();
      const verdict = await runCheckRelease(prepared.releaseRoot, node, env, deadline - Date.now());
      if (verdict.candidate) {
        const warnings = verdict.candidate.warnings ?? [];
        await recordPhase("validating", {
          origin: {
            releaseAdmission: {
              owner: "candidate",
              candidateVersion: prepared.version,
              verdict: verdict.ok ? "admit" : "refuse",
              ...(verdict.reason ? { reason: verdict.reason } : {}),
              warnings: warnings.slice(0, UPDATE_RUN_DIAGNOSTIC_LIMIT),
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
      params.signal?.throwIfAborted();
      if (!verdict.ok) {
        return await fail(
          "release-check-failed",
          `The new version failed its checks: ${verdict.reason ?? "unknown"}. No new version was activated.`,
          verdict.detail,
        );
      }
      await verifyServingRelease(serving);
      releaseRoot = await publishStaging(staging);
      staging = undefined;
      if (target.kind === "git") {
        const repaired = await runCommandWithTimeout(
          ["git", "-C", target.checkout, "worktree", "repair", releaseRoot],
          { timeoutMs: 30_000 },
        );
        if (repaired.code !== 0) {
          return await fail(
            "release-registration-failed",
            "The new version could not be registered with Git. No new version was activated.",
            repaired.stderr,
          );
        }
      }
      if (params.launcherDropIn) {
        const { inspectSystemdLauncherDropIn } =
          await import("../daemon/systemd-launcher-drop-in.js");
        const currentLauncher = await inspectSystemdLauncherDropIn(runningRoot, env);
        if (!isDeepStrictEqual(currentLauncher, params.launcherDropIn)) {
          return await fail(
            "service-launcher-changed",
            "The Gateway launcher changed during the update. No service files were changed. Rerun the update.",
          );
        }
      }
      const warnings: string[] = [];
      const { launcher, previous } = await attachLauncher({
        prefix,
        runningRoot,
        selected: serving.selection?.capture.target,
        convertService: globalPackage && !params.launcherDropIn,
        preferPatchedNode: params.restart ?? true,
        env,
        warn: (message) => warnings.push(message),
      });
      if (target.kind === "git" && target.checkout !== runningRoot) {
        await markForwarding(target.checkout, launcher, env);
      }
      if (warnings.length > 0) {
        await recordStep({
          step: "service-definition",
          status: "completed",
          detail: warnings.join("\n"),
        });
      }
      if (servingVersion && (compareSemverStrings(servingVersion, prepared.version) ?? 0) > 0) {
        const schemas = await readReleaseSchemas(releaseRoot);
        if (
          !schemas ||
          (knownBuild &&
            serving.schemas &&
            schemas.state <= serving.schemas.state &&
            schemas.agent <= serving.schemas.agent)
        ) {
          await maintainPlugins(releaseRoot);
        }
      }
      if (frontendRoot) {
        try {
          await markForwarding(frontendRoot, launcher, env);
        } catch (error) {
          await recordStep({
            step: "forwarding",
            status: "failed",
            detail: `The npm entry could not be attached to the resident launcher: ${formatErrorMessage(error)}. It remains a separate CLI.`,
          });
        }
      }
      params.signal?.throwIfAborted();
      const record = await recordPhase("activating", {
        after: {
          version: prepared.version,
          ...(firstSwitch && target.kind === "git" ? { sha: target.sha } : {}),
          ...(buildId ? { buildId } : {}),
        },
      });
      await verifyServingRelease(serving, env);
      const trialTarget = path.relative(prefix, releaseRoot);
      try {
        await createTrialPending(
          {
            runId: params.runId,
            target: trialTarget,
            previous,
            version: prepared.version,
            buildId,
            acceptCapabilities: params.acceptCapabilities,
          },
          prefix,
        );
      } catch (error) {
        if (
          (!firstSwitch && !params.launcherDropIn) ||
          (await readTrial(prefix))?.target !== trialTarget
        ) {
          throw error;
        }
      }
      undoPinChannel = false;
      if (superseded) {
        await interruptSuperseded(superseded);
      }
      return { status: "pending", record };
    } catch (error) {
      if (params.signal?.aborted) {
        return await fail("interrupted", "Update interrupted. No new version was activated.");
      }
      if (error instanceof UpdatePreMutationError) {
        return await fail(error.reason, error.message);
      }
      throw error;
    } finally {
      const abandonedRoot = staging?.releaseRoot ?? releaseRoot;
      if (
        abandonedRoot &&
        (!releaseRoot || (await readTrial(prefix))?.target !== path.relative(prefix, releaseRoot))
      ) {
        if (gitCheckout) {
          await runCommandWithTimeout(
            gitCommandArgv(gitCheckout, ["worktree", "remove", "--force", abandonedRoot]),
            { timeoutMs: 30_000, killProcessTree: true },
          ).catch(() => undefined);
        }
        await fs
          .rm(staging?.path ?? path.dirname(abandonedRoot), { recursive: true, force: true })
          .catch(() => undefined);
      }
      try {
        if (undoPinChannel) {
          await writeUpdateChannel(params.gitPin?.previousChannel);
        }
      } finally {
        await lock.release().catch(() => undefined);
      }
    }
  } catch (error) {
    return await fail(
      "update-failed",
      "The update failed. No new version was activated.",
      sliceUtf16Safe(formatUncaughtError(error), 0, UPDATE_RUN_TEXT_LIMIT),
    );
  }
}
