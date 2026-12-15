import type { PluginHostCleanupFailure } from "../plugins/host-hook-cleanup.types.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import type { PluginServicesHandle } from "../plugins/services.js";
import type { GatewayPluginReloadStatus } from "./server-plugin-reload-status.types.js";

export function createGatewayPluginRuntimeGeneration(params: {
  getServices: () => PluginServicesHandle | null;
  setServices: (services: PluginServicesHandle | null) => void;
}) {
  let reloadStatus: GatewayPluginReloadStatus | undefined;
  const failedBuilds = new Map<string, string>();
  return {
    recordBuildFailures(failures: readonly PluginHostCleanupFailure[]): unknown[] {
      const errors: unknown[] = [];
      for (const { pluginId, failedBuildVersion, error } of failures) {
        if (failedBuildVersion) {
          failedBuilds.set(pluginId, failedBuildVersion);
          errors.push(error);
        }
      }
      return errors;
    },
    assertBuildsRetired(pluginIds: ReadonlySet<string>) {
      for (const [id, version] of failedBuilds) {
        if (pluginIds.has(id)) {
          throw new Error(
            `Plugin ${id} ${version} did not finish retiring. Restart the Gateway before reloading this plugin.`,
          );
        }
      }
    },
    getReloadStatus: () => reloadStatus,
    currentServices: params.getServices,
    setServices: params.setServices,
    setReloadStatus: (status: GatewayPluginReloadStatus | undefined) => {
      reloadStatus = status;
    },
    finishReload: (
      previousReloadStatus: GatewayPluginReloadStatus | undefined,
      outcome: "applied" | "restored" | "failed" | "unchanged",
      pluginIds: ReadonlySet<string>,
      registry: PluginRegistry,
      unavailablePluginIds: ReadonlySet<string>,
      reportFailure?: (reason: string) => void,
    ) => {
      if (outcome === "unchanged") {
        reloadStatus = previousReloadStatus;
        return;
      }
      const restoredIds =
        outcome === "restored"
          ? new Set(
              registry.plugins
                .filter(
                  (record) =>
                    record.status === "loaded" &&
                    (record.format === "bundle" || getPluginInstance(record)?.acceptingCalls),
                )
                .map((record) => record.id),
            )
          : pluginIds;
      const failedIds = new Set(
        previousReloadStatus?.phase === "failed"
          ? previousReloadStatus.pluginIds.filter(
              (id) => !pluginIds.has(id) || !restoredIds.has(id),
            )
          : [],
      );
      for (const id of pluginIds) {
        if (
          outcome === "failed" ||
          (outcome === "restored" && unavailablePluginIds.has(id) && !restoredIds.has(id))
        ) {
          failedIds.add(id);
        }
      }
      for (const id of failedBuilds.keys()) {
        failedIds.add(id);
      }
      reloadStatus = failedIds.size
        ? {
            phase: "failed",
            pluginIds: [...failedIds].toSorted(),
            reason: failedBuilds.size
              ? "A plugin build did not finish retiring. Restart the Gateway to clear the failed retirement."
              : "Plugin activation or recovery failed. Retry openclaw plugins reload <id> after admitted work settles, or restart the Gateway. Inspect the Gateway log for the failure.",
          }
        : undefined;
      if (outcome === "failed" && reloadStatus?.reason) {
        reportFailure?.(reloadStatus.reason);
      }
    },
  };
}
