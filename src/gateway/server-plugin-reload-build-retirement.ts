import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { PluginHostCleanupResult } from "../plugins/host-hook-cleanup.types.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { waitForPluginRegistryRetirement } from "../plugins/runtime.js";
import type { createGatewayPluginRuntimeGeneration } from "./server-plugin-runtime-generation.js";

export function createBuildRetirement(
  previousRegistry: PluginRegistry,
  changedPluginIds: ReadonlySet<string>,
  pluginRuntimeGeneration: Pick<
    ReturnType<typeof createGatewayPluginRuntimeGeneration>,
    "assertBuildsRetired" | "recordBuildFailures"
  >,
  recordCleanup: (result: PluginHostCleanupResult) => void,
) {
  const retirementErrors: unknown[] = [];
  return {
    drainIds(resourceHandoffIds: ReadonlySet<string>) {
      pluginRuntimeGeneration.assertBuildsRetired(changedPluginIds);
      const drainPluginIds = new Set(resourceHandoffIds);
      for (const entry of previousRegistry.runtimeLifecycles) {
        if (changedPluginIds.has(entry.pluginId) && entry.lifecycle.retireBuild) {
          drainPluginIds.add(entry.pluginId);
        }
      }
      return drainPluginIds;
    },
    async retire(nextRegistry: PluginRegistry) {
      if (
        nextRegistry.runtimeLifecycles.some(
          (entry) => changedPluginIds.has(entry.pluginId) && entry.lifecycle.retireBuild,
        )
      ) {
        const { retirePluginBuilds } = await import("../plugins/host-hook-cleanup.js");
        const retired = await retirePluginBuilds({
          previous: previousRegistry,
          next: nextRegistry,
          pluginIds: changedPluginIds,
        });
        retirementErrors.push(...pluginRuntimeGeneration.recordBuildFailures(retired.failures));
      }
    },
    async finish(activationErrors: unknown[]) {
      const retired = await waitForPluginRegistryRetirement(previousRegistry, {
        deferConsumers: true,
      });
      recordCleanup(retired);
      activationErrors.push(
        ...retirementErrors,
        ...pluginRuntimeGeneration.recordBuildFailures(retired.failures),
      );
      throwCollectedErrors(activationErrors, activationErrors.map(formatErrorMessage).join("; "));
    },
  };
}
