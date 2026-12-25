import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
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
import type { UpdateRunRecord, UpdateRunStep } from "./update-run-record.js";
import { recordUpdateRunStepAsync } from "./update-run-write.async.js";

const PLUGIN_WARNING_PREFIX = "warning:plugin-not-loaded:";
const PLUGIN_ID_LIMIT = 200;

type ServingRelease = { version: string; buildId?: string | null };

function pluginWarningStep(id: string): string {
  return `${PLUGIN_WARNING_PREFIX}${truncateUtf16Safe(id, PLUGIN_ID_LIMIT)}`;
}

function activePluginWarnings(run: UpdateRunRecord): UpdateRunStep[] {
  return run.steps.filter(
    (step) => step.status === "completed" && step.step.startsWith(PLUGIN_WARNING_PREFIX),
  );
}

export async function readLastInstalledRun(current: boolean): Promise<UpdateRunRecord | undefined> {
  return (
    await listUpdateRunsAsync({ limit: 1, succeeded: true, excludeRepairs: true }, {}, { current })
  )[0];
}

function isServingRun(run: UpdateRunRecord, serving?: ServingRelease): boolean {
  const { version, buildId } = serving ?? {
    version: VERSION,
    buildId: resolveRuntimeServiceBuildId(),
  };
  return run.after.version === version && (!run.after.buildId || run.after.buildId === buildId);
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
      step: pluginWarningStep(id),
      status: "completed",
      detail: `Plugin ${truncateUtf16Safe(id, PLUGIN_ID_LIMIT)} did not load after the update. Run \`${formatCliCommand("openclaw plugins doctor")}\` to see why.`,
    });
  }
}

export async function reconcileBootPlugins(
  pluginsNotLoaded: readonly string[],
  maintenance: UpdateRunStepInput,
): Promise<void> {
  const run = await readLastInstalledRun(true);
  if (!run || !isServingRun(run)) {
    return;
  }
  const active = new Set(pluginsNotLoaded.map(pluginWarningStep));
  for (const { step } of activePluginWarnings(run)) {
    if (!active.has(step)) {
      await recordPluginStep(run.runId, {
        step,
        status: "skipped",
        detail: "The plugin loaded on a later Gateway start or is no longer enabled.",
      });
    }
  }
  const runs = await listUpdateRunsAsync(
    { limit: UPDATE_OWED_STEP_HISTORY, excludeReason: "dry-run" },
    {},
    { current: true },
  );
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
  run: UpdateRunRecord | undefined,
  serving?: ServingRelease,
): string[] {
  return run && isServingRun(run, serving)
    ? activePluginWarnings(run).flatMap(({ detail }) => detail ?? [])
    : [];
}
