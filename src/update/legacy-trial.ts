import fs from "node:fs/promises";
import path from "node:path";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { withGatewayRecoveryDatabase } from "../cli/update-cli/update-command-database-engine.js";
import { resolveConfigPath } from "../config/paths.js";
import { wakeUpdateRunWatcher } from "../gateway/update-run-watcher.js";
import { resolveRealpathOrAbsolute as canonical } from "../infra/boundary-path.js";
import { ignoreMissingPath } from "../infra/errno.js";
import {
  activeGitReleaseLauncherPrefix,
  servingGitReleaseSlot,
} from "../infra/git-release-paths.js";
import { sendUpdateResultTelemetry } from "../infra/update-result-telemetry.js";
import { persistInterruptedUpdateObservationAsync } from "../infra/update-run-interruption-worker.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { isUpdateRepairRun } from "../infra/update-run-record.js";
import { recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import {
  legacyTrialReceipt,
  legacyTrialSchema,
  type LegacyTrial,
  type LegacyTrialReceipt,
} from "./legacy-trial-record.js";
import { resolvePrefix } from "./store.js";

async function readLegacyTrial(prefix: string) {
  const text = await fs
    .readFile(path.join(prefix, "releases", ".trial"), "utf8")
    .catch(ignoreMissingPath);
  const record = text === undefined ? null : safeParseJsonRecord(text);
  return record && legacyTrialSchema.safeParse(record).data;
}

async function matchesSelectedRelease(root: string, target: string, prefix: string) {
  const slot = servingGitReleaseSlot(prefix);
  const [running, selected, candidate, realPrefix] = await Promise.all(
    [root, slot, path.resolve(path.dirname(slot), target), prefix].map((entry) =>
      fs.realpath(entry).catch(() => undefined),
    ),
  );
  return Boolean(
    running &&
    realPrefix &&
    running === selected &&
    running === candidate &&
    running.startsWith(path.join(realPrefix, "releases") + path.sep),
  );
}

async function selectedTrial(root: string, buildId: string | null, prefix: string) {
  const trial = await readLegacyTrial(prefix);
  return trial &&
    trial.version === VERSION &&
    trial.buildId === buildId &&
    (await matchesSelectedRelease(root, trial.target, prefix))
    ? trial
    : undefined;
}

export async function prepareLegacyTrialRun(
  runId: string,
  root: string,
  assertCurrent: () => void,
  env = { ...process.env },
) {
  const trial = await selectedTrial(root, resolveRuntimeServiceBuildId(), resolvePrefix(env));
  if (!trial) {
    return;
  }
  const context = captureOpenClawStateWorkerContext({ env });
  const run = await getUpdateRunAsync(runId, { env, path: context.admission.databasePath });
  if (
    !run ||
    run.status !== "running" ||
    run.target.kind !== "git" ||
    isUpdateRepairRun(run) ||
    !["activating", "restarting", "verifying"].includes(run.phase)
  ) {
    return;
  }
  await recordUpdateRunStepAsync(
    runId,
    { step: legacyTrialReceipt(trial).step, status: "completed", endedAtMs: Date.now() },
    { context, env, assertCurrent, requireNoRecovery: true },
  );
}

export async function captureLegacyTrial(root: string | null, buildId: string | null) {
  const prefix = activeGitReleaseLauncherPrefix() ?? resolvePrefix();
  const trial = root && buildId ? await selectedTrial(root, buildId, prefix) : undefined;
  return trial?.attempts ? trial : undefined;
}

export async function disarmLegacyTrial(root: string, trial: LegacyTrial) {
  const prefix = activeGitReleaseLauncherPrefix() ?? resolvePrefix();
  if (!(await matchesSelectedRelease(root, trial.target, prefix))) {
    return undefined;
  }
  const receipt = legacyTrialReceipt(trial);
  const current = await readLegacyTrial(prefix);
  if (current !== null && (!current || legacyTrialReceipt(current).step !== receipt.step)) {
    return undefined;
  }
  if (current) {
    await fs.rm(path.join(prefix, "releases", ".trial"), { force: true });
  }
  const local =
    canonical(prefix) === canonical(resolvePrefix()) &&
    (!trial.config || canonical(trial.config) === canonical(resolveConfigPath(process.env)));
  const env = local
    ? { ...process.env }
    : { OPENCLAW_STATE_DIR: path.dirname(prefix), OPENCLAW_CONFIG_PATH: trial.config };
  const recover = () => recoverLegacyTrialRun(receipt, env);
  return { prefix, recover: local ? recover : () => withGatewayRecoveryDatabase(env, recover) };
}

async function recoverLegacyTrialRun(receipt: LegacyTrialReceipt, env: NodeJS.ProcessEnv) {
  const context = captureOpenClawStateWorkerContext({ env });
  const result = await persistInterruptedUpdateObservationAsync(context, {
    legacyReady: receipt,
    detail: "The selected legacy Git release is core-ready after its original updater exited.",
    verification: {
      runningVersion: receipt.version,
      runningBuildId: receipt.buildId,
      pid: process.pid,
      booted: true,
      serviceRunning: true,
      versionMatch: true,
      coreReady: true,
      settled: true,
    },
  });
  if (result?.updateResult) {
    void sendUpdateResultTelemetry(result.updateResult, { env: context.environment });
  }
  if (result?.run && !result.retry) {
    wakeUpdateRunWatcher(result.run.runId);
  }
  return result !== undefined && !result.retry;
}
