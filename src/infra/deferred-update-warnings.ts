import {
  DEFERRED_UPDATE_MODEL_RETIREMENT_WARNING,
  hasCompletedUpdateModelRetirement,
} from "./update-deferred-model-retirement.js";
import { readRetiredPluginVersionDriftWarnings } from "./update-plugin-version-warnings.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import type { UpdateRunResult } from "./update-run-result.js";
import type { UpdateStepResult } from "./update-step-result.js";

type PluginUpdate = NonNullable<NonNullable<UpdateRunResult["postUpdate"]>["plugins"]>;

type DeferredUpdateWarningOptions = {
  finallyReportedPluginIds?: ReadonlySet<string>;
  pluginUpdate?: PluginUpdate;
  readUpdateRun?: () => Pick<UpdateRunRecord, "steps"> | undefined;
};

export async function readRetiredDeferredUpdateWarnings(
  messages: readonly (string | undefined)[],
  options: DeferredUpdateWarningOptions = {},
): Promise<ReadonlySet<string>> {
  const retired = readRetiredPluginVersionDriftWarnings(messages, options.pluginUpdate);
  if (
    messages.includes(DEFERRED_UPDATE_MODEL_RETIREMENT_WARNING) &&
    hasCompletedUpdateModelRetirement(options.readUpdateRun?.())
  ) {
    retired.add(DEFERRED_UPDATE_MODEL_RETIREMENT_WARNING);
  }
  const pluginWarnings = new Map<string, string>();
  const latestByPlugin = new Map<string, string>();
  for (const message of messages) {
    const pluginId =
      message &&
      /^Plugin "([^"]+)" (?:state migration is pending|data\/settings upgrade is unfinished):/u.exec(
        message,
      )?.[1];
    if (message && pluginId) {
      pluginWarnings.set(message, pluginId);
      latestByPlugin.set(pluginId, message);
    }
  }
  if (!pluginWarnings.size) {
    return retired;
  }
  const { readDeferredPluginMigrationsAsync } = await import("./deferred-plugin-migrations.js");
  const pending = new Set(
    (await readDeferredPluginMigrationsAsync()).map(({ pluginId }) => pluginId),
  );
  for (const [message, pluginId] of pluginWarnings) {
    if (
      !pending.has(pluginId) ||
      latestByPlugin.get(pluginId) !== message ||
      options.finallyReportedPluginIds?.has(pluginId)
    ) {
      retired.add(message);
    }
  }
  return retired;
}

export async function retainCurrentDeferredUpdateWarnings(
  warnings: readonly string[],
  options: DeferredUpdateWarningOptions = {},
): Promise<string[]> {
  const retired = await readRetiredDeferredUpdateWarnings(warnings, options).catch(
    () => new Set<string>(),
  );
  return warnings.filter((warning) => !retired.has(warning));
}

export function retireDeferredUpdateStepWarnings(
  step: UpdateStepResult,
  retired: ReadonlySet<string>,
): UpdateStepResult {
  const reported = step.warnings ?? (step.advisory ? [step.advisory.message] : []);
  const warnings = reported.filter((message) => !retired.has(message));
  if (warnings.length === reported.length) {
    return step;
  }
  return {
    ...step,
    warnings,
    ...(step.advisory
      ? {
          advisory: {
            ...step.advisory,
            message: warnings.join("\n") || "Warnings settled during post-core convergence.",
          },
        }
      : {}),
  };
}
