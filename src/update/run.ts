import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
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
import { mutateConfigFileWithRetry, withConfigMutationExclusive } from "../config/mutate.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { gitCommandArgv } from "../infra/git-exec.js";
import { gitReleaseSlot, servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { createGitReleaseDirs } from "../infra/git-release.js";
import { npmBesideNode, resolveNpmCommand } from "../infra/npm-command.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { resolveUpdateInstallKind } from "../infra/update-check.js";
import {
  isFullGitObjectId,
  resolveDevUpdateTargetRevision,
  type DevUpdateTarget,
} from "../infra/update-dev-target.js";
import * as gitRuntime from "../infra/update-git-runtime.js";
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
import { settleTrialHistory } from "../infra/update-run-trial.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
} from "../infra/update-run-write.async.js";
import { describeUnsupportedGit } from "../infra/update-runner-git-commands.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { forecastStateDatabaseCheck } from "../state/state-database-check-advisory.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { attachLauncher, markForwarding } from "./attach-launcher.js";
import type { checkRelease } from "./check-release.js";
import {
  checkUpdateInstallationSlot,
  gitPinDowngradeRisk,
  readGitPinInstallation,
  detectUpdateInstall,
  isNodeOnlyUpdateInstallation,
  resolveInstalledPackageFrontend,
} from "./installation-identity.js";
import { canWriteUpdatePackage } from "./package-write-access.js";
import { checkNodeNpm, preflight } from "./preflight.js";
import { prepareGit } from "./prepare-git.js";
import { preparePackage } from "./prepare-package.js";
import {
  captureServingRelease,
  readNestedGitSlot,
  readReleaseSchemas,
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
  removeTrial,
  resolvePrefix,
  switchLink,
  syncTrial,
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

export function writeUpdateChannel(channel: UpdateChannel | undefined, preserveWriter = false) {
  const write = (lastTouchedVersionOverride?: string) =>
    mutateConfigFileWithRetry({
      writeOptions: { lastTouchedVersionOverride },
      mutate: (next) => {
        next.update = { ...next.update, channel };
      },
    });
  return preserveWriter
    ? withConfigMutationExclusive(async (cfg) => {
        const slot = servingGitReleaseSlot(resolvePrefix());
        const version =
          cfg.meta?.lastTouchedVersion ?? (await gitRuntime.readServingBuildVersion(slot));
        return write(version ?? undefined);
      })
    : write();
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
  gitPin?: { ref: string; yes?: boolean; json: boolean; previousChannel?: UpdateChannel };
  requestedChannel?: UpdateChannel;
  sha?: string;
  firstDevSwitch?: { devTarget?: DevUpdateTarget; reapplyLocalOverrides?: boolean };
  node?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  acceptCapabilities?: boolean;
  forecastStateCheck?: boolean;
}): Promise<UpdateRunOutcome> {
  const timeoutMs = params.timeoutMs ?? PREPARE_DEADLINE_MS;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const { runId, channel, acceptCapabilities, requestedChannel, sha, tag } = params;
  const env = params.env ?? process.env;
  const prefix = resolvePrefix(env);
  const node = params.node ?? process.execPath;
  const recordStep = (step: UpdateRunStep) => recordUpdateRunStepAsync(runId, step, { env });
  const recordPhase = (phase: UpdateRunPhase, patch: UpdateRunPhasePatch = {}) =>
    recordUpdateRunPhaseAsync(runId, phase, patch, { env });
  const finishRun = (result: FinishUpdateRunInput) => finishUpdateRunAsync(runId, result, { env });
  let supersededTrial: Trial | undefined;
  const interrupt = (id: string) =>
    finishUpdateRunAsync(id, { status: "failed", reason: "interrupted" }, { env });
  const interruptSuperseded = async (id: string) => {
    if ((await getUpdateRunAsync(id, { env }))?.status === "running") {
      await interrupt(id);
    }
  };
  let undoPinChannel: (() => Promise<unknown>) | undefined;
  const pluginOptions = { node, env, channel, acceptCapabilities };
  const maintainPlugins = async (root: string) => {
    const options = { root, ...pluginOptions, timeoutMs: remainingMs() };
    const { plugins, step } = await runPluginMaintenance(options);
    await recordStep(step);
    return plugins?.changed === true;
  };
  const current = async (version: string, selected: ServingRelease): Promise<UpdateRunOutcome> => {
    await verifyServingRelease(selected);
    if (supersededTrial && isDeepStrictEqual(await readTrial(prefix), supersededTrial)) {
      await interruptSuperseded(supersededTrial.runId);
      await removeTrial(prefix);
    }
    const pluginsChanged = await maintainPlugins(selected.root);
    await finishRun({ status: "skipped", reason: "already-current" });
    undoPinChannel = undefined;
    return { status: "current", version, pluginsChanged };
  };
  const fail = async (reason: string, message: string, output?: string) => {
    const detail = output
      ? sliceUtf16Safe(stripAnsi(output).trim(), -UPDATE_RUN_TEXT_LIMIT)
      : undefined;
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
  let candidateRoot: string | undefined;
  let rollbackRoot: string | undefined;
  let layoutRebuilt = false;
  const selectsRollback = async (root: string) =>
    (await fs.realpath(gitReleaseSlot(prefix))) === (await fs.realpath(root));
  let gitCheckout: string | undefined;
  const discardBuild = async (root: string) => {
    if (gitCheckout) {
      await runCommandWithTimeout(
        gitCommandArgv(gitCheckout, ["worktree", "remove", "--force", root]),
        { timeoutMs: 30_000, killProcessTree: true },
      ).catch(() => undefined);
    }
    await fs.rm(path.dirname(root), { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    const lock = await acquireUpdateLock({ runId, deadlineMs: timeoutMs }, prefix);
    if (!lock.acquired) {
      return await fail("update-running", `Update ${lock.lock.runId} is already running.`);
    }
    try {
      const trial = await readTrial(prefix);
      if (trial?.phase === "trial" || trial?.phase === "restoring") {
        return await fail(
          "update-running",
          "Another update is switching releases. Wait for the Gateway to finish starting, then update again.",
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
        const currentVersion = owner ? owner.version : params.runningVersion;
        if (!pin.yes && gitPinDowngradeRisk(currentVersion, target.version) !== false) {
          await recordPhase("requested", { before: { version: currentVersion } });
          const controller = new AbortController();
          const cancelDeadline = scheduleAbsoluteDeadline(deadline, () => controller.abort());
          const decision = await requestUpdateDowngradeConfirmation({
            json: pin.json,
            currentVersion: currentVersion ?? "an unknown Gateway version",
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
      const firstSwitch = params.firstDevSwitch;
      const gitPin = sha && isFullGitObjectId(sha) && !firstSwitch;
      const gitTarget = resolveTargetKind("git", requestedChannel) === "git";
      const legacyPin = !trial && gitPin && gitTarget && (await readNestedGitSlot(prefix));
      const serving = await captureServingRelease({
        runningRoot: owner?.root ?? params.runningRoot,
        runningVersion: owner?.version ?? params.runningVersion,
        prefix,
        trial,
        nestedSlot: legacyPin ? legacyPin.nested : undefined,
        env,
      });
      const servingVersion = owner ? owner.version : serving.version;
      const knownBuild =
        !owner ||
        (serving.selection && owner.root === serving.root && servingVersion === serving.version);
      const servingSha = knownBuild ? serving.sha : null;
      const runningRoot = serving.root;
      if (pin || serving.selection) {
        const buildId = knownBuild ? serving.selection?.capture.release.build : undefined;
        const before = { version: servingVersion, sha: servingSha, buildId };
        await recordPhase("requested", { before });
      }
      await settleTrialHistory(trial, undefined, env);
      const excludeRunIds = superseded ? [runId, superseded] : [runId];
      for (;;) {
        const unfinished = await listUpdateRunsAsync(
          { active: true, limit: 100, excludeRunIds },
          { env },
          { current: true },
        );
        if (unfinished.length === 0) {
          break;
        }
        for (const run of unfinished) {
          await interrupt(run.runId);
        }
      }
      const probeMs = () => Math.min(10_000, remainingMs());
      const missingGit = await describeUnavailableMacosSystemGit(runCommandWithTimeout, {
        timeoutMs: probeMs(),
      });
      const install = missingGit
        ? ({ kind: "package" } as const)
        : await detectUpdateInstall(runningRoot);
      const packageInstall = install.kind === "package";
      const targetKind = resolveTargetKind(install.kind, requestedChannel);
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
      const nodeNpm =
        isBunRuntime(node) || (node === process.execPath && process.versions.bun)
          ? undefined
          : npmBesideNode(node);
      if (targetKind === "package" && !firstSwitch && nodeNpm) {
        const refusal = await checkNodeNpm(nodeNpm, env, probeMs());
        if (refusal) {
          return await fail("missing-tool", refusal.message, refusal.detail);
        }
      }
      const releases = path.join(prefix, "releases");
      const globalPackage =
        targetKind === "package" && !runningRoot.startsWith(releases + path.sep);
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
      const frontend = tag?.startsWith("file:")
        ? await resolveInstalledPackageFrontend(path.resolve(tag.slice(5)))
        : undefined;
      if (pin && requestedChannel && requestedChannel !== pin.previousChannel) {
        if (Date.now() >= deadline) {
          return await timedOut();
        }
        await writeUpdateChannel(requestedChannel, Boolean(legacyPin));
        undoPinChannel = () => writeUpdateChannel(pin.previousChannel, Boolean(legacyPin));
      }
      if (pin && Date.now() >= deadline) {
        return await timedOut();
      }
      const staging = await allocateStaging({}, prefix);
      candidateRoot = staging.releaseRoot;
      if (firstSwitch) {
        const unsupported = await describeUnsupportedGit(runCommandWithTimeout, {
          timeoutMs: probeMs(),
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
      const devTarget = firstSwitch?.devTarget;
      target ??= await resolveCandidate({
        kind: firstSwitch ? "git" : targetKind,
        channel,
        checkout: gitCheckout,
        tag,
        sha: sha ?? (devTarget && resolveDevUpdateTargetRevision(devTarget)),
        timeoutMs: remainingMs(),
        staging: staging.path,
        onReplaySkipped: async (detail) => {
          await recordStep({ step: "prepare:local-replay", status: "completed", detail });
        },
      });
      await recordPhase("staging", {
        target: {
          kind: target.kind,
          version: target.version,
          ...(target.kind === "git" ? { sha: target.sha } : {}),
        },
      });
      const alreadyCurrent =
        target.kind === "package"
          ? packageInstall &&
            isPackageTargetAlreadyCurrent({
              currentVersion: serving.version,
              targetVersion: target.version,
              target: target.spec,
            })
          : !firstSwitch &&
            !(pin && sha && (superseded || serving.selection?.sourceRollback)) &&
            (await gitTargetIsCurrent(target, servingSha, remainingMs()));
      if (alreadyCurrent) {
        return await current(target.version, serving);
      }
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
      const build = { staging: staging.path, node, timeoutMs: remainingMs(), onStep };
      const prepared =
        target.kind === "git"
          ? await prepareGit({ ...target, ...build, runningRoot })
          : await preparePackage({
              ...target,
              ...build,
              env,
              npm: nodeNpm ? [nodeNpm] : resolveNpmCommand([]),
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
      const { version, buildId } = prepared;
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
        version === serving.version &&
        buildId === (await gitRuntime.readBuiltGatewayBuildId(runningRoot))
      ) {
        return await current(version, serving);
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
            `This version predates release updates. To install it manually, run: npm i -g ${JSON.stringify(`openclaw@${target.version}`)}. The current version is still running.`,
          );
        }
      }
      const checkStartedAtMs = Date.now();
      const verdict = await runCheckRelease(prepared.releaseRoot, node, env, deadline - Date.now());
      if (verdict.candidate) {
        const warnings = [...(verdict.candidate.warnings ?? [])];
        const stateCheck =
          verdict.ok &&
          params.forecastStateCheck &&
          verdict.candidate.stateDatabase &&
          runningRoot === (await fs.realpath(params.runningRoot))
            ? forecastStateDatabaseCheck(verdict.candidate.stateDatabase)
            : undefined;
        if (stateCheck) {
          warnings.unshift(stateCheck);
        }
        await recordPhase("validating", {
          origin: {
            releaseAdmission: {
              owner: "candidate",
              candidateVersion: version,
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
      if (!verdict.ok) {
        return await fail(
          "release-check-failed",
          `The new version failed its checks: ${verdict.reason ?? "unknown"}. The current version is still running.`,
          verdict.detail,
        );
      }
      await verifyServingRelease(serving);
      const releaseRoot = await publishStaging(staging);
      candidateRoot = releaseRoot;
      if (target.kind === "git") {
        const repair = ["git", "-C", target.checkout, "worktree", "repair", releaseRoot];
        const repaired = await runCommandWithTimeout(repair, { timeoutMs: 30_000 });
        if (repaired.code !== 0) {
          return await fail(
            "release-registration-failed",
            "The new version could not be registered with Git. The current version is still running.",
            repaired.stderr,
          );
        }
        if (legacyPin && legacyPin.nested) {
          const rollbackSha =
            owner?.version === null && owner.root === serving.root ? serving.sha : servingSha;
          if (!rollbackSha || !isFullGitObjectId(rollbackSha)) {
            return await fail(
              "release-check-failed",
              "Could not identify the running Git build for rollback.",
            );
          }
          const dirs = await createGitReleaseDirs(prefix);
          rollbackRoot = dirs.releaseRoot;
          const rebuilt = await prepareGit({
            checkout: runningRoot,
            runningRoot,
            sha: rollbackSha,
            staging: dirs.releasePrefix,
            node,
            timeoutMs: remainingMs(),
            onStep: (name, status) => onStep("rollback:" + name, status),
          });
          if (!rebuilt.ok) {
            return await fail(
              rebuilt.reason,
              "The running version could not be rebuilt for rollback. It is still running.",
              rebuilt.stderrTail,
            );
          }
          const timeout = Math.min(30_000, remainingMs());
          const probe = await runReleaseCommand(rollbackRoot, node, env, ["--version"], timeout);
          const built = probe.code === 0 && (await gitRuntime.readBuiltRuntimeCommit(rollbackRoot));
          if (built !== rollbackSha) {
            return await fail(
              "release-check-failed",
              "The rebuilt rollback version could not start as the running build.",
              probe.stderr,
            );
          }
        }
      }
      const downgrade = servingVersion && (compareSemverStrings(servingVersion, version) ?? 0) > 0;
      const schemas = downgrade && (await readReleaseSchemas(releaseRoot));
      const servingSchemas = knownBuild && serving.schemas;
      const maintainBeforeTrial =
        downgrade &&
        (!schemas ||
          (servingSchemas &&
            schemas.state <= servingSchemas.state &&
            schemas.agent <= servingSchemas.agent));
      if (rollbackRoot) {
        await verifyServingRelease(serving, env);
        await switchLink(rollbackRoot, prefix, serving.root);
        layoutRebuilt = true;
      }
      const warnings: string[] = [];
      const { launcher, previous } = await attachLauncher({
        prefix,
        runningRoot: rollbackRoot ?? runningRoot,
        selected: rollbackRoot ?? serving.selection?.capture.target,
        convertService: globalPackage,
        env,
        warn: (message) => warnings.push(message),
      });
      const checkout = target.kind === "git" && target.checkout !== runningRoot && target.checkout;
      if (checkout && !legacyPin) {
        await markForwarding(checkout, launcher, prefix);
      }
      if (legacyPin && checked.unverifiedService) {
        warnings.push(
          `OpenClaw could not verify the service start command. Check that it uses ${launcher} before restarting the Gateway.`,
        );
      }
      const warning = warnings.join("\n");
      await (warning &&
        recordStep({ step: "service-definition", status: "completed", detail: warning }));
      if (maintainBeforeTrial) {
        await maintainPlugins(releaseRoot);
      }
      if (frontend) {
        await markForwarding(frontend.root, launcher, prefix).catch((error: unknown) => {
          const detail = `The npm entry could not be attached to the resident launcher: ${formatErrorMessage(error)}. It remains a separate CLI.`;
          return recordStep({ step: "forwarding", status: "failed", detail });
        });
      }
      const record = await recordPhase("activating", {
        after: {
          version,
          ...(target.kind === "git" && (firstSwitch || rollbackRoot) ? { sha: target.sha } : {}),
          ...(buildId ? { buildId } : {}),
        },
      });
      await verifyServingRelease(serving, env);
      if (rollbackRoot && !(await selectsRollback(rollbackRoot))) {
        return await fail("release-selection-mismatch", "The build changed. Retry the update.");
      }
      const trialTarget = path.relative(prefix, releaseRoot);
      const pending = { runId, previous, version, buildId, acceptCapabilities };
      let syncFailed = false;
      candidateRoot = undefined;
      try {
        await createTrialPending({ ...pending, target: trialTarget }, prefix);
      } catch (error) {
        if ((await readTrial(prefix))?.target !== trialTarget) {
          candidateRoot = releaseRoot;
          throw error;
        }
        syncFailed =
          !firstSwitch &&
          (!legacyPin || (await syncTrial(prefix).catch(() => null))?.status !== "synced");
      }
      undoPinChannel = undefined;
      if (checkout && legacyPin) {
        await markForwarding(checkout, launcher, prefix).catch((error: unknown) => {
          const detail = `Update queued; checkout attachment failed: ${formatErrorMessage(error)}.`;
          return recordStep({ step: "checkout-forwarding", status: "failed", detail }).catch(
            console.warn,
          );
        });
      }
      if (superseded) {
        await interruptSuperseded(superseded).catch(console.warn);
      }
      if (syncFailed) {
        const message =
          "The update is queued but saving it could not be confirmed. No restart was requested. Run `openclaw update status` before restarting.";
        const step = { step: "trial-sync", status: "failed", detail: message } as const;
        const saved = await recordStep(step).catch(() => undefined);
        const queued = saved ?? { ...record, steps: [...record.steps, step] };
        return { status: "failed", reason: "update-failed", message, record: queued };
      }
      return firstSwitch ? { status: "pending", record } : { status: "pending" };
    } catch (error) {
      if (error instanceof UpdatePreMutationError) {
        return await fail(error.reason, error.message);
      }
      throw error;
    } finally {
      try {
        if (candidateRoot) {
          await discardBuild(candidateRoot);
        }
        if (rollbackRoot && !layoutRebuilt) {
          layoutRebuilt = await selectsRollback(rollbackRoot).catch(() => false);
          if (!layoutRebuilt) {
            await discardBuild(rollbackRoot);
          }
        }
        await undoPinChannel?.();
      } finally {
        await lock.release().catch(() => undefined);
      }
    }
  } catch (error) {
    return await fail(
      "update-failed",
      layoutRebuilt
        ? "The current commit is unchanged and its release layout was rebuilt. The requested commit was not queued. Run the update again to retry."
        : "The update failed before anything changed. The current version is still running.",
      sliceUtf16Safe(formatUncaughtError(error), 0, UPDATE_RUN_TEXT_LIMIT),
    );
  }
}

export async function runCheckRelease(
  root: string,
  node: string,
  env: NodeJS.ProcessEnv,
  leftMs: number,
) {
  if (leftMs <= 0) {
    return { ok: false, reason: "timed out", detail: "" };
  }
  const args = ["--timeout", String(Math.ceil(leftMs / 1000)), "check-release", "--json"];
  const result = await runReleaseCommand(root, node, env, args, leftMs);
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
  const result = await runReleaseCommand(root, node, env, args, timeoutMs, 5_000);
  // SAFETY: the child is this release's own `update plugins --json`, which writes updatePluginsAfterCoreUpdate's result.
  const plugins = result.parsed as PostCorePluginUpdateResult | undefined;
  if (plugins) {
    plugins.npm.outcomes = [
      ...new Map(plugins.npm.outcomes.map((outcome) => [outcome.pluginId, outcome])).values(),
    ];
  }
  const failures = plugins?.npm.outcomes.filter((outcome) => outcome.status === "error") ?? [];
  const failed =
    result.code !== 0 ||
    !plugins ||
    plugins.status === "error" ||
    plugins.sync.errors.length > 0 ||
    failures.length > 0;
  const failedIds = failures.map((outcome) => outcome.pluginId);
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

async function runReleaseCommand(
  root: string,
  node: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  timeoutMs: number,
  killGraceMs?: number,
) {
  const childEnv = { ...env };
  delete childEnv.OPENCLAW_LAUNCHER_IPC;
  const probe = args[0] === "--version";
  if (probe) {
    childEnv.OPENCLAW_RELEASE_LAUNCHER_FORWARDED = "1";
  }
  const runReleaseChildCommand =
    args[0] === "plugins-on-boot"
      ? (await import("../gateway/windows-boot-plugin-command.js")).runWindowsBootPluginCommand
      : runCommandWithTimeout;
  const result = await runReleaseChildCommand(
    probe
      ? [node, path.join(root, "dist", "index.js"), ...args]
      : [node, path.join(root, "openclaw.mjs"), "update", ...args],
    { cwd: root, baseEnv: childEnv, timeoutMs, killProcessTree: true, killGraceMs },
  );
  return {
    code: result.termination === "exit" ? result.code : null,
    parsed: safeParseJson(result.stdout.trim().split("\n").at(-1) ?? ""),
    stderr: result.stderr.slice(-8192),
  };
}
