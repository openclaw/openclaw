import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatCliCommand } from "../cli/command-format.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { sha256Hex } from "./crypto-digest.js";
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

function displayPluginId(id: string): string {
  return id.length <= PLUGIN_ID_LIMIT
    ? id
    : `${truncateUtf16Safe(id, PLUGIN_ID_LIMIT)}… (${sha256Hex(id).slice(0, 12)})`;
}

function pluginWarningStep(id: string): string {
  return `${PLUGIN_WARNING_PREFIX}${displayPluginId(id)}`;
}

export function isPluginWarningStep(step: Pick<UpdateRunStep, "step">): boolean {
  return step.step.startsWith(PLUGIN_WARNING_PREFIX);
}

function activePluginWarnings(run: UpdateRunRecord): UpdateRunStep[] {
  return run.steps.filter((step) => step.status === "completed" && isPluginWarningStep(step));
}

async function readServingRun(
  release: ServingRelease,
  current: boolean,
): Promise<UpdateRunRecord | undefined> {
  const runs = await listUpdateRunsAsync(
    { limit: 1, succeeded: true, excludeRepairs: true, installedRelease: release },
    {},
    { current },
  );
  return runs[0];
}

function localRelease(): ServingRelease {
  return { version: VERSION, buildId: resolveRuntimeServiceBuildId() };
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
      detail: `Plugin ${displayPluginId(id)} did not load after the update. Run \`${formatCliCommand("openclaw plugins doctor")}\` to see why.`,
    });
  }
}

export async function reconcileBootPlugins(
  pluginsNotLoaded: readonly string[],
  maintenance: UpdateRunStepInput,
): Promise<void> {
  const run = await readServingRun(localRelease(), true);
  if (!run) {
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

export async function readPluginWarnings(
  serving: ServingRelease = localRelease(),
): Promise<string[]> {
  const run = await readServingRun(serving, false);
  return run ? activePluginWarnings(run).flatMap(({ detail }) => detail ?? []) : [];
}
