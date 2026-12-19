import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isGatewayProtocolResponseError } from "../../packages/gateway-client/src/protocol-request.js";
import { wakeUpdateRunWatcher } from "../gateway/update-run-watcher.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import type { UpdateRunStepInput } from "../infra/update-run-mutation.types.js";
import { createPluginMaintenanceRetry } from "../infra/update-run-notice.js";
import { getUpdateRunAsync, getUpdateRunStatusAsync } from "../infra/update-run-reader.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import { finishUpdateRunAsync, recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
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

/** Every ready boot converges installed plugins without holding core readiness open. */
export function schedulePluginMaintenance(): void {
  wakeUpdateRunWatcher(undefined, () =>
    withCommandProcessScope(async () => {
      const phase = (await readTrial(resolvePrefix()))?.phase;
      if (phase === "pending" || phase === "trial" || phase === "restoring") {
        return;
      }
      let pluginIds: string[] = [];
      let step: UpdateRunStepInput | undefined;
      try {
        // Updater and plugin-install modules stay off the Gateway's startup path.
        const [
          { runPluginMaintenance },
          { readUpdateChannelConfig },
          { resolveEffectiveUpdateChannel },
          { resolveStartupInstallStatus },
          { resolvePluginBatchReload },
          { pluginConvergenceSettled },
        ] = await Promise.all([
          import("./run.js"),
          import("../cli/update-cli/update-command-config.js"),
          import("../infra/update-channels.js"),
          import("../infra/update-install-status.js"),
          import("../cli/plugins-lifecycle-client.js"),
          import("../cli/update-cli/update-command-plugins-internals.js"),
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
        // A Gateway that just booted serves every installed plugin; reload targets must confirm.
        step.settlePluginConvergence = pluginConvergenceSettled(result.plugins);
        const targets = result.plugins?.reloadTargets ?? [];
        pluginIds = targets.map((target) => target.pluginId);
        if (targets.length > 0) {
          if (!reload) {
            throw new Error("The serving Gateway was not found for plugin reload");
          }
          // The child released its lease; the batch owner verifies its published install hashes.
          const application = await reload(targets).catch((error: unknown) => {
            if (
              !isGatewayProtocolResponseError(error) ||
              error.gatewayCode !== "UNAVAILABLE" ||
              !isRecord(error.details) ||
              error.details.retryActivation !== true
            ) {
              throw error;
            }
            // The Gateway only authorizes activation replay after an uncommitted drain timeout
            // with runtime restoration intact. Retry once with the same install preconditions.
            getAsyncWorkSignal()?.throwIfAborted();
            return reload(targets);
          });
          if (application.restartRequired) {
            throw new Error(
              application.warnings?.join("\n") || "Gateway restart required to load edited code.",
            );
          }
          step.settlePluginConvergence &&= pluginIds.every((id) =>
            application.pluginIds.includes(id),
          );
          if (application.warnings?.length) {
            step.detail = redactSensitiveText(
              [step.detail, ...application.warnings].filter(Boolean).join("\n"),
              { mode: "tools" },
            );
          }
        }
        getAsyncWorkSignal()?.throwIfAborted();
        step.endedAtMs = Date.now();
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
      // History is only an output: ordinary boots neither create runs nor send notices.
      const { lastRun } = await getUpdateRunStatusAsync();
      const pluginStep = lastRun?.steps.find((entry) => entry.step === "plugins");
      if (
        lastRun?.after?.version === VERSION &&
        (!pluginStep || pluginStep.status === "pending" || pluginStep.status === "in_progress") &&
        (!lastRun.after.buildId || lastRun.after.buildId === resolveRuntimeServiceBuildId())
      ) {
        await recordUpdateRunStepAsync(lastRun.runId, step);
        wakeUpdateRunWatcher(lastRun.runId);
      } else if (step.detail || step.failureFacts) {
        // A successful child can defer repair. With no writable history step,
        // its warning and retry advice are the operator's only recovery guidance.
        log.warn([step.detail, step.failureFacts?.[0]?.message].filter(Boolean).join("\n"));
      }
    }, getAsyncWorkSignal()),
  );
}

/** Both trial formats attach only after the candidate has established core readiness. */
async function attachInstallerGitWrapper(previous: string, prefix: string): Promise<void> {
  // Point at the resident launcher, not this release, so rollback keeps the CLI in sync.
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
  // Ready releases prune by owned path; stale updater records do not gate preparation.
  void collectReleases(prefix)
    .then(({ warnings }) => {
      for (const warning of warnings) {
        log.warn(warning);
      }
    })
    .catch((error: unknown) => log.warn(`Release collection failed: ${String(error)}`));
  // An app-published trial has no ledger run; its app reports the outcome.
  const run = trial?.outcome && trial.runId ? await getUpdateRunAsync(trial.runId) : undefined;
  if (
    trial?.outcome &&
    run &&
    (!trial.reported || run.status === "running" || !run.verification.coreReady)
  ) {
    const outcome = trial.outcome;
    const buildId = resolveRuntimeServiceBuildId();
    // Only the release that actually booted may claim successful activation.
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
    // The terminal trial handed ownership to this Gateway, not its expired preparer.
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
  // Preparation refuses an active trial after taking its lock.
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

/** Separately retire the legacy rollback trial at core readiness. */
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

/** Called after the listener is serving, including the old release after a rollback. */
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
