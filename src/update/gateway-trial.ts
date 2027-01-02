import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isGatewayProtocolResponseError } from "../../packages/gateway-client/src/protocol-request.js";
import { settleOwedServiceDefinition } from "../cli/update-cli/update-command-owed.js";
import { resolveIsNixMode } from "../config/paths.js";
import { wakeUpdateRunWatcher } from "../gateway/update-run-watcher.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import type { UpdateRunStepInput } from "../infra/update-run-mutation.types.js";
import { createPluginMaintenanceRetry } from "../infra/update-run-notice.js";
import { owesPluginConvergence, UPDATE_OWED_STEP_HISTORY } from "../infra/update-run-owed-step.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunStepAsync,
  reportReleaseCleanup,
} from "../infra/update-run-write.async.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { listFailedPluginIds } from "../plugins/runtime.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { retireStandaloneGitWrapper } from "./git-wrapper.js";
import type { LegacyTrial } from "./legacy-trial-record.js";
import {
  collectReleases,
  launcherTrial,
  readTrial,
  readUpdateLock,
  retireDeadUpdateLock,
  resolvePrefix,
  writeTrial,
  type Trial,
} from "./store.js";

const log = createSubsystemLogger("gateway/update-run");

export function schedulePluginMaintenance(observer: { pluginMaintenanceRunning?: boolean }): void {
  if (resolveIsNixMode()) {
    return;
  }
  wakeUpdateRunWatcher(undefined, async () => {
    const phase = (await readTrial(resolvePrefix()))?.phase ?? "";
    if (observer.pluginMaintenanceRunning || ["pending", "trial", "restoring"].includes(phase)) {
      return;
    }
    observer.pluginMaintenanceRunning = true;
    await withCommandProcessScope(async () => {
      let pluginIds: string[] = [];
      let action: "update" | "reload" | "load" = "update";
      let step: UpdateRunStepInput | undefined;
      try {
        const [
          { runPluginMaintenance },
          { readUpdateChannelConfig },
          { resolveEffectiveUpdateChannel },
          { currentUpdateCheckLifecycle },
          { resolvePluginBatchReload },
          { pluginConvergenceSettled },
        ] = await Promise.all([
          import("./release-commands.js"),
          import("../cli/update-cli/update-command-config.js"),
          import("../infra/update-channels.js"),
          import("../infra/update-check-lifecycle.js"),
          import("../cli/plugins-lifecycle-client.js"),
          import("../cli/update-cli/update-command-plugins-internals.js"),
        ]);
        const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
        if (!root) {
          throw new Error("Running release root not found");
        }
        const [{ storedChannel }, { status }, reload] = await Promise.all([
          readUpdateChannelConfig(false),
          currentUpdateCheckLifecycle().initialize(),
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
        if (targets.length > 0) {
          action = "reload";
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
            const warnings = [`${pluginIds.join(", ")} replacement waits for running turns.`];
            return { pluginIds: new Array<string>(), warnings, restartRequired: false };
          });
          if (application.restartRequired) {
            throw new Error(
              application.warnings?.join("\n") || "Gateway restart required to load edited code.",
            );
          }
          pluginIds = pluginIds.filter((id) => !application.pluginIds.includes(id));
          step.detail = redactSensitiveText(
            [step.detail, ...(application.warnings ?? [])].filter(Boolean).join("\n"),
            { mode: "tools" },
          );
        }
        step.settlePluginConvergence =
          step.status === "completed" &&
          pluginIds.length === 0 &&
          pluginConvergenceSettled(result.plugins);
        getAsyncWorkSignal()?.throwIfAborted();
        if (step.settlePluginConvergence && listFailedPluginIds().length > 0) {
          action = "load";
          pluginIds = listFailedPluginIds();
          throw new Error(`Plugins not loaded: ${pluginIds.join(", ")}.`);
        }
        step.endedAtMs = Date.now();
      } catch (error) {
        if (getAsyncWorkSignal()?.aborted) {
          return;
        }
        step = {
          ...step,
          step: "plugins",
          status: "failed",
          endedAtMs: Date.now(),
          failureFacts: [createPluginMaintenanceRetry(action, pluginIds).fact],
          detail: redactSensitiveText([step?.detail, String(error)].filter(Boolean).join("\n"), {
            mode: "tools",
          }),
        };
      }
      const runs = await listUpdateRunsAsync({ limit: UPDATE_OWED_STEP_HISTORY });
      const lastRun = runs.find((run) => run.after?.version === VERSION);
      const pluginStep = lastRun?.steps.find((entry) => entry.step === "plugins");
      if (
        lastRun?.after &&
        ([undefined, "pending", "in_progress"].includes(pluginStep?.status) ||
          (pluginStep?.status === "failed" &&
            (step.settlePluginConvergence ||
              (step.status === "failed" && !owesPluginConvergence(lastRun))))) &&
        (!lastRun.after.buildId || lastRun.after.buildId === resolveRuntimeServiceBuildId())
      ) {
        await recordUpdateRunStepAsync(lastRun.runId, {
          failureFacts: [],
          ...step,
          detail: step.detail || undefined,
        });
        wakeUpdateRunWatcher(lastRun.runId);
      } else if (step.detail || step.failureFacts) {
        log.warn([step.detail, step.failureFacts?.[0]?.message].filter(Boolean).join("\n"));
      }
    }, getAsyncWorkSignal()).finally(() => {
      observer.pluginMaintenanceRunning = false;
    });
  });
}

async function attachInstallerGitWrapper(previous: string, prefix: string): Promise<void> {
  const { error } = await retireStandaloneGitWrapper({
    previousRoot: path.resolve(prefix, previous),
    replacementRoot: path.join(prefix, "openclaw"),
  }).catch((e: unknown) => ({
    error: `Could not attach the installer Git wrapper to the release launcher: ${String(e)}`,
  }));
  if (error) {
    log.warn(error);
  }
}

async function settleRunFromTrial(trial: Trial | null, prefix = resolvePrefix()): Promise<void> {
  void collectReleases(prefix)
    .catch((e: unknown) => ({ warnings: [`Release collection failed: ${String(e)}`] }))
    .then(({ warnings }) => reportReleaseCleanup(warnings, trial?.outcome && trial.runId));
  const run = trial?.outcome && trial.runId ? await getUpdateRunAsync(trial.runId) : undefined;
  if (
    trial?.outcome &&
    run &&
    (!trial.reported || run.status === "running" || !run.verification.coreReady)
  ) {
    const buildId = resolveRuntimeServiceBuildId();
    if (trial.outcome.status === "succeeded" && trial.buildId && buildId !== trial.buildId) {
      return;
    }
    if (trial.outcome.status === "succeeded") {
      const { writeLauncher } = await import("./launcher.js");
      await writeLauncher(prefix).catch((e: unknown) =>
        log.warn(`Launcher refresh failed: ${String(e)}`),
      );
      await attachInstallerGitWrapper(trial.previous, prefix);
      await settleOwedServiceDefinition(trial.runId);
    }
    if (!trial.reported) {
      trial.reported = true;
      await writeTrial(trial, prefix);
    }
    await retireDeadUpdateLock(await readUpdateLock(prefix), prefix);
    const notLoaded = listFailedPluginIds();
    const { fact } = createPluginMaintenanceRetry("load", notLoaded);
    const failedEarlier = run.steps.some((s) => s.step === "plugins" && s.status === "failed");
    if (trial.outcome.status === "succeeded" && notLoaded.length > 0 && !failedEarlier) {
      await recordUpdateRunStepAsync(trial.runId, {
        step: "plugins",
        status: "failed",
        loadWarningOnly: true,
        failureFacts: [fact],
        detail: `Plugins not loaded: ${notLoaded.join(", ")}.`,
      }).catch((e: unknown) => log.warn(`${notLoaded.join(", ")}: ${fact.message} ${String(e)}`));
    }
    const finished = await settleTrialHistory(trial, {
      runningVersion: VERSION,
      ...(buildId ? { runningBuildId: buildId } : {}),
      booted: true,
      serviceRunning: true,
      coreReady: true,
      ...(trial.outcome.status === "succeeded" ? { versionMatch: true } : {}),
    });
    if (finished) {
      wakeUpdateRunWatcher(trial.runId);
      if (trial.outcome.status === "succeeded" && ["win32", "linux"].includes(process.platform)) {
        await withCommandProcessScope(async () => {
          getAsyncWorkSignal()?.throwIfAborted();
          const [{ resolveGatewayService }, terminal] = await Promise.all([
            import("../daemon/service.js"),
            import("../daemon/terminal-cli.js"),
          ]);
          const service = resolveGatewayService();
          const command = await service.readCommand(process.env, { requireEffective: true });
          getAsyncWorkSignal()?.throwIfAborted();
          if (command) {
            await terminal.installGatewayTerminalCli({
              env: process.env,
              command,
              warn: log.warn,
              refreshOnly: process.platform !== "win32",
            });
          } else {
            log.warn("Terminal command setup skipped: the Gateway command could not be read.");
          }
        }, getAsyncWorkSignal()).catch((error: unknown) => {
          if (!getAsyncWorkSignal()?.aborted) {
            log.warn(`Terminal command setup failed: ${String(error)}`);
          }
        });
      }
    }
    return;
  }
  if (trial && ["pending", "trial", "restoring"].includes(trial.phase)) {
    return;
  }
  const lock = await readUpdateLock(prefix);
  if (lock?.dead && (await getUpdateRunAsync(lock.runId))?.status === "running") {
    await finishUpdateRunAsync(lock.runId, { status: "failed", reason: "interrupted" });
  }
  await retireDeadUpdateLock(lock, prefix);
}

export async function observeLegacyTrialReadiness(
  buildId: string | null,
  runningRoot: string | null,
  captured?: LegacyTrial,
): Promise<(() => Promise<boolean>) | undefined> {
  const { captureLegacyTrial, disarmLegacyTrial } = await import("./legacy-trial.js");
  const trial = captured ?? (await captureLegacyTrial(runningRoot, buildId));
  if (!trial || !runningRoot) {
    return undefined;
  }
  const settled = await disarmLegacyTrial(runningRoot, trial);
  if (settled) {
    await attachInstallerGitWrapper(
      path.resolve(path.dirname(servingGitReleaseSlot(settled.prefix)), trial.previous),
      settled.prefix,
    );
  }
  return settled?.recover;
}

export async function announceReady(buildId: string | null): Promise<void> {
  const supervised = process.env.OPENCLAW_LAUNCHER_IPC === "1" && process.send && process.connected;
  const confirmed = supervised ? await launcherTrial({ buildId }) : null;
  if (confirmed?.phase === "committed" && confirmed.outcome?.status === "succeeded") {
    try {
      const { recordCommittedTrialConvergence } = await import("../state/state-upgrade.js");
      await recordCommittedTrialConvergence();
    } catch (error) {
      log.warn(`Could not record committed startup convergence: ${String(error)}`);
    }
  }
  await settleRunFromTrial(confirmed ?? (await readTrial()));
}
