import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import type {
  PluginHostCleanupFailure,
  PluginHostCleanupResult,
} from "./host-hook-cleanup.types.js";
import type { PluginInstanceDisposalResult } from "./plugin-instance.types.js";

export function summarizePluginRetirementResults(
  results: readonly PromiseSettledResult<PluginHostCleanupResult>[],
  message: string,
): PluginHostCleanupResult {
  throwSettledAggregate(results, message);
  const completed = results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  return {
    cleanupCount: completed.reduce((count, result) => count + result.cleanupCount, 0),
    failures: completed.flatMap((result) => result.failures),
  };
}

export function appendPluginInstanceCleanupFailures(
  failures: PluginHostCleanupFailure[],
  pluginId: string,
  result: PluginInstanceDisposalResult,
): void {
  for (const error of result.errors) {
    if (failures.some((failure) => failure.pluginId === pluginId && failure.error === error)) {
      continue;
    }
    failures.push({ pluginId, hookId: "instance", error });
  }
}
