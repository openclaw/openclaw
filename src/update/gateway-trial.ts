import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { wakeUpdateRunWatcher } from "../gateway/update-run-watcher.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { UPDATE_RUN_TEXT_LIMIT } from "../infra/update-run-limits.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import type { UpdateRunRecord, UpdateRunStep } from "../infra/update-run-record.js";
import { updateRunStepsFromResultStep } from "../infra/update-run-step.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunStepAsync,
  recordUpdateRunVerificationAsync,
} from "../infra/update-run-write.async.js";
import { redactSensitiveText } from "../logging/redact.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { formatUpdatePluginRetryLine } from "../shared/update-plugin-retry-line.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import type { LegacyTrial } from "./legacy-trial-record.js";
import {
  readTrial,
  readUpdateLock,
  retireDeadUpdateLock,
  resolvePrefix,
  writeTrial,
  type Trial,
} from "./store.js";

/** In-memory handoff from verified readiness to the one post-ready scheduler. */
type GatewayReadyTrial = { trial: Trial; finished: UpdateRunRecord };

async function warnPostReadyWork(detail: string): Promise<void> {
  // Keep warning logging off the launcher's import-only IPC path.
  const { createSubsystemLogger } = await import("../logging/subsystem.js");
  createSubsystemLogger("gateway/update-run").warn(detail);
}

/** The ready core serves while its own code updates and reloads installed plugins. */
async function maintainPlugins(trial?: Pick<Trial, "runId" | "acceptCapabilities">): Promise<void> {
  let pluginIds: string[] = [];
  let step: UpdateRunStep | undefined;
  let reloadAdvisory: string | undefined;
  try {
    // Updater and plugin-install modules stay off the Gateway's startup path.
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
      channel: resolveEffectiveUpdateChannel({
        configChannel: storedChannel,
        currentVersion: VERSION,
        installKind: status.installKind,
        git: status.git,
      }).channel,
      timeoutMs: 10 * 60_000,
      acceptCapabilities: trial?.acceptCapabilities === true,
    });
    step = result.step;
    const targets = result.plugins?.reloadTargets ?? [];
    pluginIds = targets.map((target) => target.pluginId);
    if (targets.length > 0) {
      if (!reload) {
        throw new Error("The serving Gateway was not found for plugin reload");
      }
      // The child released its lease; the batch owner verifies its exact published install hashes.
      const application = await reload(targets);
      if (application.restartRequired) {
        throw new Error(
          application.warnings?.join("\n") || "Gateway restart required to load edited code.",
        );
      }
      if (step.status === "completed" && application.warnings?.length) {
        reloadAdvisory = redactSensitiveText(application.warnings.join("\n"), { mode: "tools" });
        step.detail = [step.detail, reloadAdvisory].filter(Boolean).join("\n");
      }
    }
    getAsyncWorkSignal()?.throwIfAborted();
    step.endedAtMs = Date.now();
    if (trial) {
      await recordUpdateRunStepAsync(trial.runId, step);
    } else {
      const warning = step.status === "failed" ? step.detail : reloadAdvisory;
      if (warning) {
        await warnPostReadyWork(warning);
      }
    }
  } catch (error) {
    if (getAsyncWorkSignal()?.aborted) {
      return;
    }
    const nextAction =
      pluginIds.length > 0
        ? `openclaw plugins reload ${pluginIds.join(" ")}`
        : "openclaw plugins update --all";
    const retry = formatUpdatePluginRetryLine(nextAction, true);
    const diagnostic = sliceUtf16Safe(
      redactSensitiveText([step?.detail, String(error)].filter(Boolean).join("\n"), {
        mode: "tools",
      }),
      0,
      Math.max(0, UPDATE_RUN_TEXT_LIMIT - retry.length - 1),
    );
    const detail = diagnostic ? `${diagnostic}\n${retry}` : retry;
    step = {
      ...step,
      step: "plugins",
      status: "failed",
      endedAtMs: Date.now(),
      detail,
    };
    if (trial) {
      await recordUpdateRunStepAsync(trial.runId, step);
    } else {
      await warnPostReadyWork(detail);
    }
  }
}

async function runPostUpdateInspections(runId: string): Promise<void> {
  const step = "post-activation doctor inspections";
  try {
    const [{ runPostActivationInspections }, { resolvePostActivationInspectionCheckIds }] =
      await Promise.all([
        import("../cli/update-cli/update-command-post-activation-inspections.js"),
        import("../flows/doctor-health-contributions.js"),
      ]);
    const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
    if (!root) {
      throw new Error("Running release root not found");
    }
    const result = await runPostActivationInspections({
      root,
      gatewayReady: true,
      checkIds: await resolvePostActivationInspectionCheckIds(),
      timeoutMs: 120_000,
      result: { status: "ok", mode: "unknown", steps: [], durationMs: 0 },
    });
    getAsyncWorkSignal()?.throwIfAborted();
    for (const projected of result.steps.flatMap(updateRunStepsFromResultStep)) {
      await recordUpdateRunStepAsync(runId, projected);
    }
    if (result.steps.length === 0) {
      await recordUpdateRunStepAsync(runId, { step, status: "completed" });
    }
  } catch (error) {
    if (getAsyncWorkSignal()?.aborted) {
      return;
    }
    // Advisory inspections cannot change the settled aggregate result.
    const detail = redactSensitiveText(
      `Doctor inspections did not run after the update (${String(error)}). Run \`openclaw doctor --lint --all\` to check this install.`,
      { mode: "tools" },
    ).slice(0, 2000);
    await recordUpdateRunStepAsync(runId, { step, status: "completed", detail });
    await recordUpdateRunStepAsync(runId, {
      step: `warning:${step}`,
      status: "completed",
      detail,
    });
  }
}

/** Schedule maintenance once before preparing the optional trial result notice. */
export async function schedulePluginMaintenance(
  readiness?: GatewayReadyTrial,
  legacyRunId?: string,
): Promise<void> {
  const trial = legacyRunId
    ? { runId: legacyRunId }
    : readiness?.trial.outcome?.status === "succeeded"
      ? readiness.trial
      : undefined;
  const accepted = wakeUpdateRunWatcher(trial?.runId, () =>
    withCommandProcessScope(async () => {
      const phase = (await readTrial())?.phase;
      if (phase === "pending" || phase === "trial" || phase === "restoring") {
        return;
      }
      await maintainPlugins(trial);
      if (trial && !getAsyncWorkSignal()?.aborted) {
        await runPostUpdateInspections(trial.runId);
      }
    }, getAsyncWorkSignal()),
  );
  if (!accepted) {
    const detail = [
      "Plugin activation did not run because the Gateway update watcher is unavailable.",
      formatUpdatePluginRetryLine("openclaw plugins update --all", true),
    ].join("\n");
    if (trial) {
      await recordUpdateRunStepAsync(trial.runId, {
        step: "plugins",
        status: "failed",
        endedAtMs: Date.now(),
        detail,
      });
    } else {
      await warnPostReadyWork(detail);
    }
  }
  const finished = readiness?.finished;
  if (finished?.steps.some((step) => step.step === "notice:ack" && step.status === "completed")) {
    try {
      const { createUpdateRunNotifier } = await import("../gateway/update-run-notice.runtime.js");
      await (
        await createUpdateRunNotifier(finished)
      )(finished, "finished");
    } catch (error) {
      // Notice failure cannot retry this boot's already scheduled plugin work.
      await warnPostReadyWork(`Update result notice failed: ${String(error)}`);
    }
  }
}

// IPC also reaches Windows, where POSIX signals cannot request a graceful child stop.
if (process.env.OPENCLAW_LAUNCHER_IPC === "1") {
  process.on("message", (message: unknown) => {
    if (
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === "openclaw.stop"
    ) {
      process.kill(process.pid, "SIGTERM");
    }
  });
  // The listener must receive stop requests without keeping a settled Gateway alive.
  process.channel?.unref();
}

async function settleRunFromTrial(
  trial: Trial | null,
  prefix = resolvePrefix(),
): Promise<GatewayReadyTrial | undefined> {
  // App-published trials use a run ID for rollback, but the app reports their outcome.
  const run = trial?.outcome && trial.runId ? await getUpdateRunAsync(trial.runId) : undefined;
  if (trial?.outcome && trial.runId && run && (!trial.reported || run.status === "running")) {
    const outcome = trial.outcome;
    const buildId = resolveRuntimeServiceBuildId();
    // Only the release that actually booted may claim successful activation.
    if (outcome.status === "succeeded" && trial.buildId && buildId !== trial.buildId) {
      return undefined;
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
    await recordUpdateRunVerificationAsync(trial.runId, {
      runningVersion: VERSION,
      ...(buildId ? { runningBuildId: buildId } : {}),
      booted: true,
      serviceRunning: true,
      coreReady: true,
      ...(outcome.status === "succeeded"
        ? { versionMatch: true }
        : {
            rollbackOutcome: {
              status: "succeeded",
              reason: outcome.reason ?? "new build failed to start",
            },
          }),
    });
    if (outcome.status === "rolled-back" && outcome.stderrTail) {
      const stderrTail = redactSensitiveText(outcome.stderrTail, { mode: "tools" });
      await recordUpdateRunStepAsync(trial.runId, {
        step: "diagnostic:startup",
        status: "completed",
        detail: stderrTail,
        stderrTail,
      });
    }
    // Verified core readiness finishes the run before any plugin work or notice preparation.
    const finished = await finishUpdateRunAsync(
      trial.runId,
      outcome.status === "succeeded"
        ? { status: "succeeded", after: { version: VERSION, buildId } }
        : {
            status: "failed",
            reason: `${outcome.reason ?? "The new version did not start"}; v${VERSION} is still running`,
          },
    );
    return { trial, finished };
  }
  // Preparation refuses an active trial after taking its lock.
  switch (trial?.phase) {
    case "pending":
    case "trial":
    case "restoring":
      return undefined;
    case undefined:
    case "committed":
    case "rolled-back":
      break;
  }
  const lock = await readUpdateLock(prefix);
  if (lock?.dead) {
    if ((await getUpdateRunAsync(lock.runId))?.status === "running") {
      await finishUpdateRunAsync(lock.runId, { status: "failed", reason: "interrupted" });
    }
    await retireDeadUpdateLock(lock, prefix);
  }
  return undefined;
}

/** Separately retire the legacy rollback trial at core readiness. */
export async function observeLegacyTrialReadiness(
  buildId: string | null,
  runningRoot: string | null,
  captured?: LegacyTrial,
): Promise<(() => Promise<boolean>) | undefined> {
  const { disarmLegacyTrial, recoverLegacyTrialRun } = await import("./legacy-trial.js");
  const receipt = await disarmLegacyTrial(runningRoot, buildId, captured);
  return (
    receipt &&
    (() => recoverLegacyTrialRun(receipt, (runId) => schedulePluginMaintenance(undefined, runId)))
  );
}

/** Called after listen, before post-ready maintenance or result-notice preparation. */
export async function announceReady(
  buildId: string | null,
): Promise<GatewayReadyTrial | undefined> {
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
    return await settleRunFromTrial(confirmed ?? (await readTrial()));
  } finally {
    process.off("message", onMessage);
    process.off("disconnect", onDisconnect);
  }
}
