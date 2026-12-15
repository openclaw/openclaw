import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isGatewayProtocolResponseError } from "../../packages/gateway-client/src/protocol-request.js";
import { wakeUpdateRunWatcher } from "../gateway/update-run-watcher.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { createPluginMaintenanceRetry } from "../infra/update-run-notice.js";
import {
  pendingPluginActivation,
  selectUpdateOwedSteps,
  UPDATE_OWED_STEP_HISTORY,
  updateRunOwesSteps,
} from "../infra/update-run-owed-step.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import type { UpdateRunStep } from "../infra/update-run-record.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import { finishUpdateRunAsync, recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { retireStandaloneGitWrapper } from "./git-wrapper.js";
import type { LegacyTrial } from "./legacy-trial-record.js";
import {
  collectReleases,
  readTrial,
  readUpdateLock,
  retireDeadUpdateLock,
  resolvePrefix,
  writeTrial,
  type Trial,
} from "./store.js";

const log = createSubsystemLogger("gateway/update-run");

export function schedulePluginMaintenance(): void {
  const scheduledAtMs = Date.now();
  wakeUpdateRunWatcher(undefined, () =>
    withCommandProcessScope(async () => {
      const phase = (await readTrial(resolvePrefix()))?.phase;
      if (phase === "pending" || phase === "trial" || phase === "restoring") {
        return;
      }
      let pluginIds: string[] = [];
      let settlePluginConvergence = false;
      let step: UpdateRunStep | undefined;
      try {
        const [
          { runPluginMaintenance },
          { readUpdateChannelConfig },
          { resolveEffectiveUpdateChannel },
          { resolveStartupInstallStatus },
          { resolvePluginBatchReload },
        ] = await Promise.all([
          import("./run.js"),
          import("../cli/update-cli/update-command-config.js"),
          import("../infra/update-channels.js"),
          import("../infra/update-install-status.js"),
          import("../cli/plugins-lifecycle-client.js"),
        ]);
        const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
        if (!root) {
          throw new Error("Running release root not found");
        }
        const [{ storedChannel }, { status }, reload] = await Promise.all([
          readUpdateChannelConfig(false),
          resolveStartupInstallStatus(false, new AbortController().signal),
          resolvePluginBatchReload(),
        ]);
        const result = await runPluginMaintenance({
          root,
          node: process.execPath,
          env: process.env,
          windowsBoot: process.platform === "win32",
          channel: resolveEffectiveUpdateChannel({
            configChannel: storedChannel,
            currentVersion: VERSION,
            installKind: status.installKind,
            git: status.git,
          }).channel,
          timeoutMs: 10 * 60_000,
        });
        step = result.step;
        const targets = result.plugins?.reloadTargets ?? [];
        pluginIds = targets.map((target) => target.pluginId);
        let activated = !result.plugins?.changed;
        if (targets.length > 0) {
          if (!reload) {
            throw new Error("The serving Gateway was not found for plugin reload");
          }
          const application = await reload(targets).catch((error: unknown) => {
            if (
              !isGatewayProtocolResponseError(error) ||
              error.gatewayCode !== "UNAVAILABLE" ||
              !isRecord(error.details) ||
              error.details.retryActivation !== true
            ) {
              throw error;
            }
            getAsyncWorkSignal()?.throwIfAborted();
            return reload(targets);
          });
          if (application.restartRequired) {
            throw new Error(
              application.warnings?.join("\n") || "Gateway restart required to load edited code.",
            );
          }
          activated = pluginIds.every((id) => application.pluginIds.includes(id));
          if (application.warnings?.length) {
            step.detail = redactSensitiveText(
              [step.detail, ...application.warnings].filter(Boolean).join("\n"),
              { mode: "tools" },
            );
          }
        }
        getAsyncWorkSignal()?.throwIfAborted();
        step.endedAtMs = Date.now();
        if (result.plugins?.bootActivationIds && step.status === "completed") {
          step.status = "pending";
          step.endedAtMs = undefined;
          activated = false;
        }
        settlePluginConvergence = result.converged && activated;
      } catch (error) {
        if (getAsyncWorkSignal()?.aborted) {
          return;
        }
        const { fact } = createPluginMaintenanceRetry(
          pluginIds.length ? "reload" : "update",
          pluginIds,
        );
        step = {
          ...step,
          step: "plugins",
          status: "failed",
          endedAtMs: Date.now(),
          failureFacts: [fact],
          detail: redactSensitiveText([step?.detail, String(error)].filter(Boolean).join("\n"), {
            mode: "tools",
          }),
        };
      }
      const runs = await listUpdateRunsAsync(
        { limit: UPDATE_OWED_STEP_HISTORY, excludeReason: "dry-run" },
        {},
        { current: true },
      );
      const pending = pendingPluginActivation(runs);
      const lastRun = runs.find((run) => {
        if (run.finishedAtMs === null || run.finishedAtMs > scheduledAtMs) {
          return true;
        }
        if (!updateRunOwesSteps(run)) {
          return false;
        }
        return (
          pending === undefined ||
          run.after.version ||
          !(
            run.status === "skipped" &&
            run.reason === "already-current" &&
            run.steps.some((entry) => entry.step === "plugins" && entry.status === "completed")
          )
        );
      });
      const pluginStep = lastRun?.steps.find((entry) => entry.step === "plugins");
      const repaired =
        pending?.length === 0
          ? []
          : [...(pending ?? []), ...(pluginStep?.pluginActivationIds ?? [])];
      if (
        settlePluginConvergence &&
        (pluginIds.length === 0 || pending !== undefined || repaired.length > 0) &&
        getActivePluginRegistry()?.plugins.some(
          (plugin) =>
            plugin.activated &&
            plugin.status === "error" &&
            (!repaired.length || repaired.includes(plugin.id)) &&
            !pluginIds.includes(plugin.id),
        )
      ) {
        settlePluginConvergence = false;
      }
      const newActivation =
        step.status === "pending" ||
        (step.status === "failed" && step.pluginActivationIds !== undefined);
      if (newActivation) {
        step.pluginActivationIds =
          pending?.length === 0 || !step.pluginActivationIds?.length
            ? []
            : [...new Set([...repaired, ...step.pluginActivationIds])];
      }
      const preparedBeforeBoot =
        lastRun?.status === "succeeded" &&
        lastRun.finishedAtMs !== null &&
        pluginStep?.endedAtMs !== undefined &&
        pluginStep.endedAtMs <= lastRun.finishedAtMs;
      const pluginOwed = selectUpdateOwedSteps(runs).some(({ id }) => id === "plugin-convergence");
      const settleLaterBoot =
        pluginStep?.status === "completed" &&
        !preparedBeforeBoot &&
        settlePluginConvergence &&
        (pending !== undefined || pluginOwed);
      if (
        lastRun?.after?.version === VERSION &&
        updateRunOwesSteps(lastRun) &&
        (lastRun.reason !== "already-current" ||
          (lastRun.finishedAtMs !== null && lastRun.finishedAtMs <= scheduledAtMs)) &&
        (settleLaterBoot ||
          !pluginStep ||
          pluginStep.status === "in_progress" ||
          ((preparedBeforeBoot ||
            pluginStep.status === "pending" ||
            pluginStep.status === "failed") &&
            (newActivation ||
              settlePluginConvergence ||
              (preparedBeforeBoot && step.status === "failed"))) ||
          (newActivation && pending !== undefined)) &&
        (!lastRun.after.buildId || lastRun.after.buildId === resolveRuntimeServiceBuildId())
      ) {
        await recordUpdateRunStepAsync(lastRun.runId, {
          ...(pluginStep?.status === "failed"
            ? { failureFacts: undefined, detail: undefined }
            : {}),
          ...(settleLaterBoot ? pluginStep : step),
          settlePluginConvergence:
            settlePluginConvergence &&
            (pending !== undefined || pluginOwed || pluginIds.length > 0),
        });
        wakeUpdateRunWatcher(lastRun.runId);
      } else if (step.detail || step.failureFacts) {
        log.warn([step.detail, step.failureFacts?.[0]?.message].filter(Boolean).join("\n"));
      }
    }, getAsyncWorkSignal()),
  );
}

async function attachInstallerGitWrapper(previous: string, prefix: string): Promise<void> {
  try {
    const { error } = await retireStandaloneGitWrapper({
      previousRoot: path.resolve(prefix, previous),
      replacementRoot: path.join(prefix, "openclaw"),
    });
    if (error) {
      log.warn(error);
    }
  } catch (error) {
    log.warn(
      `Could not attach the installer Git wrapper to the release launcher: ${String(error)}`,
    );
  }
}

async function settleRunFromTrial(trial: Trial | null, prefix = resolvePrefix()): Promise<void> {
  void collectReleases(prefix)
    .then(({ warnings }) => {
      for (const warning of warnings) {
        log.warn(warning);
      }
    })
    .catch((error: unknown) => log.warn(`Release collection failed: ${String(error)}`));
  const run = trial?.outcome && trial.runId ? await getUpdateRunAsync(trial.runId) : undefined;
  if (
    trial?.outcome &&
    run &&
    (!trial.reported || run.status === "running" || !run.verification.coreReady)
  ) {
    const outcome = trial.outcome;
    const buildId = resolveRuntimeServiceBuildId();
    if (outcome.status === "succeeded" && trial.buildId && buildId !== trial.buildId) {
      return;
    }
    if (outcome.status === "succeeded") {
      await attachInstallerGitWrapper(trial.previous, prefix);
    }
    if (!trial.reported) {
      trial.reported = true;
      await writeTrial(trial, prefix);
    }
    const preparationLock = await readUpdateLock(prefix);
    if (preparationLock?.dead) {
      await retireDeadUpdateLock(preparationLock, prefix);
    }
    const finished = await settleTrialHistory(trial, {
      runningVersion: VERSION,
      ...(buildId ? { runningBuildId: buildId } : {}),
      booted: true,
      serviceRunning: true,
      coreReady: true,
      ...(outcome.status === "succeeded" ? { versionMatch: true } : {}),
    });
    if (!finished) {
      return;
    }
    wakeUpdateRunWatcher(trial.runId);
    if (finished.steps.some((step) => step.step === "notice:ack" && step.status === "completed")) {
      const { createUpdateRunNotifier } = await import("../gateway/update-run-notice.runtime.js");
      await (
        await createUpdateRunNotifier(finished)
      )(finished, "finished");
    }
    return;
  }
  if (trial && ["pending", "trial", "restoring"].includes(trial.phase)) {
    return;
  }
  const lock = await readUpdateLock(prefix);
  if (lock?.dead) {
    if ((await getUpdateRunAsync(lock.runId))?.status === "running") {
      await finishUpdateRunAsync(lock.runId, { status: "failed", reason: "interrupted" });
    }
    await retireDeadUpdateLock(lock, prefix);
  }
}

export async function observeLegacyTrialReadiness(
  buildId: string | null,
  runningRoot: string | null,
  captured?: LegacyTrial,
): Promise<(() => Promise<boolean>) | undefined> {
  const { captureLegacyTrial, disarmLegacyTrial, recoverLegacyTrialRun } =
    await import("./legacy-trial.js");
  const trial = captured ?? (await captureLegacyTrial(runningRoot, buildId));
  if (!trial) {
    return undefined;
  }
  const receipt = await disarmLegacyTrial(runningRoot, buildId, trial);
  if (receipt) {
    const prefix = resolvePrefix();
    await attachInstallerGitWrapper(
      path.resolve(path.dirname(servingGitReleaseSlot(prefix)), trial.previous),
      prefix,
    );
  }
  return receipt && (() => recoverLegacyTrialRun(receipt));
}

export async function announceReady(buildId: string | null): Promise<void> {
  if (process.env.OPENCLAW_LAUNCHER_IPC !== "1" || !process.send || !process.connected) {
    return await settleRunFromTrial(await readTrial());
  }
  const { promise, resolve, reject } = Promise.withResolvers<Trial | null>();
  const onMessage = (message: unknown) => {
    if (
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === "openclaw.trial" &&
      "trial" in message
    ) {
      // SAFETY: the launcher is the only peer on this private Node IPC channel and sends its trial record.
      resolve(message.trial as Trial | null);
    }
  };
  const onDisconnect = () => resolve(null);
  process.on("message", onMessage);
  process.once("disconnect", onDisconnect);
  try {
    process.send({ type: "openclaw.ready", buildId }, (error) => {
      if (error) {
        reject(error);
      }
    });
    const confirmed = await promise;
    if (confirmed?.phase === "committed" && confirmed.outcome?.status === "succeeded") {
      try {
        const { recordCommittedTrialConvergence } = await import("../state/state-upgrade.js");
        await recordCommittedTrialConvergence();
      } catch (error) {
        log.warn(`Could not record committed startup convergence: ${String(error)}`);
      }
    }
    await settleRunFromTrial(confirmed ?? (await readTrial()));
  } finally {
    process.off("message", onMessage);
    process.off("disconnect", onDisconnect);
  }
}
