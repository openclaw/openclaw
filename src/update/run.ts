import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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
import { mutateConfigFileWithRetry } from "../config/mutate.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { gitCommandArgv } from "../infra/git-exec.js";
import { gitReleaseSlot } from "../infra/git-release-paths.js";
import { createGitReleaseDirs } from "../infra/git-release.js";
import { npmBesideNode, resolveNpmCommand } from "../infra/npm-command.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import {
  packageReleaseLinkTarget,
  switchPackageReleaseLink,
} from "../infra/package-release-slot.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { resolveUpdateInstallKind } from "../infra/update-check.js";
import {
  isFullGitObjectId,
  resolveDevUpdateTargetRevision,
  type DevUpdateTarget,
} from "../infra/update-dev-target.js";
import { readBuiltGatewayBuildId, readBuiltRuntimeCommit } from "../infra/update-git-runtime.js";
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
import { parsePackageOpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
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
import { prepareGit, type PrepareResult } from "./prepare-git.js";
import { preparePackage } from "./prepare-package.js";
import {
  captureServingRelease,
  readNestedGitSlot,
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
  gitPin?: { ref: string; yes?: boolean; json: boolean; previousChannel?: UpdateChannel };
  requestedChannel?: UpdateChannel;
  sha?: string;
  firstDevSwitch?: { devTarget?: DevUpdateTarget; reapplyLocalOverrides?: boolean };
  node?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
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
  let supersededTrial: Trial | undefined;
  const interrupt = (runId: string) =>
    finishUpdateRunAsync(runId, { status: "failed", reason: "interrupted" }, { env });
  const interruptSuperseded = async (runId: string) => {
    if ((await getUpdateRunAsync(runId, { env }))?.status === "running") {
      await interrupt(runId);
    }
  };
  let serving: ServingRelease | undefined;
  let undoPinChannel: (() => Promise<unknown>) | undefined;
  const maintainPlugins = async (root: string) => {
    const { plugins, step } = await runPluginMaintenance({
      root,
      node,
      env,
      channel: params.channel,
      timeoutMs: remainingMs(),
      acceptCapabilities: params.acceptCapabilities,
    });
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
  const fail = async (
    reason: string,
    message: string,
    output?: string,
  ): Promise<UpdateRunOutcome> => {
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
  let candidateRoot: string | undefined;
  let publishedTarget: string | undefined;
  let rollbackRoot: string | undefined;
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
    const lock = await acquireUpdateLock({ runId: params.runId, deadlineMs: timeoutMs }, prefix);
    if (!lock.acquired) {
      return fail("update-running", `Update ${lock.lock.runId} is already running.`);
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
        try {
          target = await resolveTarget({
            kind: "git",
            channel: params.channel,
            checkout: params.runningRoot,
            ...(params.sha ? { sha: params.sha } : { tag: pin.ref }),
            timeoutMs: remainingMs(),
          });
        } catch (error) {
          return await noTarget(error);
        }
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
      const firstSwitch = params.firstDevSwitch;
      const gitPin =
        params.sha && !firstSwitch && resolveTargetKind("git", params.requestedChannel) === "git";
      const legacyPin = !trial && gitPin && (await readNestedGitSlot(prefix));
      serving = await captureServingRelease({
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
          await interrupt(run.runId);
        }
      }
      const missingGit = await describeUnavailableMacosSystemGit(runCommandWithTimeout, {
        timeoutMs: Math.min(10_000, remainingMs()),
      });
      const install = missingGit
        ? ({ kind: "package" } as const)
        : await detectUpdateInstall(runningRoot);
      const targetKind = resolveTargetKind(install.kind, params.requestedChannel);
      const isPackage = install.kind === "package";
      const residentPackage = isPackage && (await hasReleaseUpdateOwner(env));
      if (isPackage && !residentPackage && (await isNodeOnlyUpdateInstallation(env))) {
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
      const refusal =
        targetKind === "package" &&
        !firstSwitch &&
        nodeNpm &&
        (await checkNodeNpm(nodeNpm, env, Math.min(10_000, remainingMs())));
      if (refusal) {
        return await fail("missing-tool", refusal.message, refusal.detail);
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
      if (pin && params.requestedChannel && Date.now() < deadline) {
        await writeUpdateChannel(params.requestedChannel);
        undoPinChannel = () => writeUpdateChannel(pin.previousChannel);
      }
      if (pin && Date.now() >= deadline) {
        return await timedOut();
      }
      const staging = await allocateStaging({}, prefix);
      candidateRoot = staging.releaseRoot;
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
      await recordPhase("staging", {
        target: {
          kind: target.kind,
          version: target.version,
          ...(target.kind === "git" ? { sha: target.sha } : {}),
        },
      });
      const alreadyCurrent =
        target.kind === "package"
          ? install.kind === "package" &&
            isPackageTargetAlreadyCurrent({
              currentVersion: serving.version,
              targetVersion: target.version,
              target: target.spec,
            })
          : !firstSwitch &&
            !(pin && params.sha && (superseded || serving.selection?.sourceRollback)) &&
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
      const buildGit = (git: Extract<UpdateTarget, { kind: "git" }>, dir: string, old?: string) =>
        prepareGit({
          checkout: git.checkout,
          runningRoot,
          sha: old ?? git.sha,
          replayedRoot: old ? undefined : git.replayedRoot,
          staging: dir,
          node,
          timeoutMs: remainingMs(),
          onStep: old ? (name, status) => onStep("rollback:" + name, status) : onStep,
        });
      const prepared: PrepareResult =
        target.kind === "git"
          ? await buildGit(target, staging.path)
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
      if (
        target.kind === "package" &&
        install.kind === "package" &&
        prepared.buildId &&
        prepared.version === serving.version &&
        prepared.buildId === (await readBuiltGatewayBuildId(runningRoot))
      ) {
        return await current(prepared.version, serving);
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
      const releaseRoot = await publishStaging(staging);
      candidateRoot = releaseRoot;
      publishedTarget = path.relative(prefix, releaseRoot);
      if (target.kind === "git") {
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
          const rebuilt = await buildGit(target, dirs.releasePrefix, rollbackSha);
          if (!rebuilt.ok) {
            return await fail(
              rebuilt.reason,
              "The running version could not be rebuilt for rollback. It is still running.",
              rebuilt.stderrTail,
            );
          }
          const timeout = Math.min(30_000, remainingMs());
          const probe = await runReleaseCommand(rollbackRoot, node, env, ["--version"], timeout);
          if (probe.code !== 0 || (await readBuiltRuntimeCommit(rollbackRoot)) !== rollbackSha) {
            return await fail(
              "release-check-failed",
              "The rebuilt rollback version could not start as the running build.",
              probe.stderr,
            );
          }
        }
      }
      const fallback = rollbackRoot;
      if (fallback && serving.selection && legacyPin) {
        await verifyServingRelease(serving);
        await switchLink(fallback, prefix);
        await switchPackageReleaseLink({
          ...serving.selection,
          expected: serving.selection.capture,
          target: packageReleaseLinkTarget(serving.selection.slot, legacyPin.canonical),
          assertCurrent: () => {},
        });
        rollbackRoot = undefined;
      }
      const warnings: string[] = [];
      const { launcher, previous } = await attachLauncher({
        prefix,
        runningRoot: fallback ?? runningRoot,
        selected: fallback ?? serving.selection?.capture.target,
        convertService: globalPackage,
        env,
        warn: (message) => warnings.push(message),
      });
      const checkout = target.kind === "git" && target.checkout !== runningRoot && target.checkout;
      if (checkout && !legacyPin) {
        await markForwarding(checkout, launcher, prefix);
      }
      const warning = warnings.join("\n");
      await (warning &&
        recordStep({ step: "service-definition", status: "completed", detail: warning }));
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
          await maintainPlugins(releaseRoot);
        }
      }
      if (frontend) {
        await markForwarding(frontend.root, launcher, prefix).catch((error: unknown) => {
          const detail = `The npm entry could not be attached to the resident launcher: ${formatErrorMessage(error)}. It remains a separate CLI.`;
          return recordStep({ step: "forwarding", status: "failed", detail });
        });
      }
      const record = await recordPhase("activating", {
        after: {
          version: prepared.version,
          ...(target.kind === "git" && (firstSwitch || fallback) ? { sha: target.sha } : {}),
          ...(prepared.buildId ? { buildId: prepared.buildId } : {}),
        },
      });
      await (fallback || verifyServingRelease(serving));
      let syncFailed = false;
      try {
        await createTrialPending(
          {
            runId: params.runId,
            target: publishedTarget,
            previous,
            version: prepared.version,
            buildId: prepared.buildId,
            acceptCapabilities: params.acceptCapabilities,
          },
          prefix,
        );
      } catch (error) {
        if ((await readTrial(prefix))?.target !== publishedTarget) {
          if (!fallback) {
            throw error;
          }
          const message =
            "The current commit is unchanged and its release layout was rebuilt. The requested commit was not queued. Run the update again to retry.";
          return await fail("update-failed", message, formatUncaughtError(error));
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
      const retained = publishedTarget && (await readTrial(prefix))?.target === publishedTarget;
      if (candidateRoot && !retained) {
        await discardBuild(candidateRoot);
      }
      if (rollbackRoot && serving) {
        const slot = gitReleaseSlot(prefix);
        const rebuilt = await fs.realpath(rollbackRoot).catch(() => undefined);
        const selected = () => fs.realpath(slot).catch(() => null);
        try {
          await verifyServingRelease(serving);
          await (rebuilt === (await selected()) ? fs.unlink(slot) : undefined);
        } catch {}
        if (rebuilt !== (await selected())) {
          await discardBuild(rollbackRoot);
        }
      }
      try {
        await undoPinChannel?.();
      } finally {
        await lock.release().catch(() => undefined);
      }
    }
  } catch (error) {
    if (error instanceof ServingReleaseError) {
      return await fail(error.reason, error.message);
    }
    return await fail(
      "update-failed",
      "The update failed before anything changed. The current version is still running.",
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
