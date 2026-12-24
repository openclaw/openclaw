import { formatCliCommand } from "../cli/command-format.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import type { UpdateRunStepInput } from "./update-run-mutation.types.js";
import {
  selectUpdateOwedSteps,
  updateOwedStepRow,
  UPDATE_OWED_STEP_HISTORY,
} from "./update-run-owed-step.js";
import { listUpdateRunsAsync } from "./update-run-reader.js";
import {
  isUpdateRepairRun,
  type UpdateRunRecord,
  type UpdateRunStep,
} from "./update-run-record.js";
import { recordUpdateRunStepAsync } from "./update-run-write.async.js";

const PLUGIN_WARNING_PREFIX = "warning:plugin-not-loaded:";

function activePluginWarnings(run: UpdateRunRecord): UpdateRunStep[] {
  return run.steps.filter(
    (step) => step.status === "completed" && step.step.startsWith(PLUGIN_WARNING_PREFIX),
  );
}

function findServingUpdateRun(runs: readonly UpdateRunRecord[]): UpdateRunRecord | undefined {
  const run = runs.find((entry) => entry.status === "succeeded" && !isUpdateRepairRun(entry));
  return run?.after.version === VERSION &&
    (!run.after.buildId || run.after.buildId === resolveRuntimeServiceBuildId())
    ? run
    : undefined;
}

async function recordPluginStep(runId: string, step: UpdateRunStep): Promise<void> {
  await recordUpdateRunStepAsync(runId, step).catch((error: unknown) =>
    createSubsystemLogger("gateway/update-run").warn(
      `Could not record plugin status: ${String(error)}`,
    ),
  );
}

export async function reportPluginsNotLoaded(
  pluginIds: readonly string[],
  runId: string,
): Promise<void> {
  for (const id of pluginIds) {
    await recordPluginStep(runId, {
      step: `${PLUGIN_WARNING_PREFIX}${id}`,
      status: "completed",
      detail: `Plugin ${id} did not load after the update. Run \`${formatCliCommand("openclaw plugins doctor")}\` to see why.`,
    });
  }
}

export async function reconcileBootPlugins(
  pluginsNotLoaded: readonly string[],
  maintenance: UpdateRunStepInput,
): Promise<void> {
  const runs = await listUpdateRunsAsync(
    { limit: UPDATE_OWED_STEP_HISTORY },
    {},
    { current: true },
  );
  const run = findServingUpdateRun(runs);
  if (!run) {
    return;
  }
  for (const { step } of activePluginWarnings(run)) {
    if (!pluginsNotLoaded.includes(step.slice(PLUGIN_WARNING_PREFIX.length))) {
      await recordPluginStep(run.runId, {
        step,
        status: "skipped",
        detail: "The plugin loaded on a later Gateway start or is no longer enabled.",
      });
    }
  }
  const owed = selectUpdateOwedSteps(runs).find(({ id }) => id === "plugin-convergence");
  if (
    owed &&
    maintenance.status === "completed" &&
    maintenance.settlePluginConvergence &&
    pluginsNotLoaded.length === 0
  ) {
    await recordPluginStep(owed.runId, updateOwedStepRow(owed.id));
  }
}

export function selectEarlierPluginWarnings(
  runs: readonly UpdateRunRecord[],
  displayedRunId: string,
): string[] {
  const run = findServingUpdateRun(runs);
  return run && run.runId !== displayedRunId
    ? activePluginWarnings(run).flatMap(({ detail }) => detail ?? [])
    : [];
}
