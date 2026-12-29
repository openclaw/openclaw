import type { PluginHostCleanupFailure } from "../plugins/host-hook-cleanup.types.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import type { PluginServicesHandle } from "../plugins/services.js";
import type { GatewayPluginReloadStatus } from "./server-plugin-reload-status.types.js";

export function createGatewayPluginRuntimeGeneration(params: {
  getServices: () => PluginServicesHandle | null;
  setServices: (services: PluginServicesHandle | null) => void;
}) {
  const updates = new Map<
    string,
    {
      owner: string;
      status: "waiting" | "failed" | "manual";
      installedVersion: string;
      runningVersion: string;
    }
  >();
  let reloadStatus: GatewayPluginReloadStatus | undefined;
  const blocked = new Set<{
    pluginId: string;
    retirement: NonNullable<PluginHostCleanupFailure["retirement"]>;
  }>();
  return {
    recordBuildFailures(
      failures: readonly PluginHostCleanupFailure[],
      onSettled?: () => void,
    ): unknown[] {
      const errors: unknown[] = [];
      for (const { pluginId, retirement, error } of failures) {
        if (retirement) {
          if (retirement.state === "pending") {
            retirement.onSettled = onSettled;
          }
          blocked.add({ pluginId, retirement });
          errors.push(error);
        }
      }
      return errors;
    },
    assertBuildsRetired(pluginIds: ReadonlySet<string>) {
      for (const entry of blocked) {
        const { pluginId, retirement } = entry;
        if (retirement.state === "retired") {
          blocked.delete(entry);
        } else if (pluginIds.has(pluginId)) {
          const action =
            retirement.state === "pending" ? "Wait for cleanup to finish" : "Restart the Gateway";
          throw new Error(
            `Plugin ${pluginId} ${retirement.version} did not finish retiring. ${action} before reloading this plugin.`,
          );
        }
      }
    },
    updates,
    getPluginUpdate: (id: string) => {
      const entryId = updates.has(id)
        ? id
        : [...updates].find(([, entry]) => entry.owner === id)?.[0];
      const update = entryId && updates.get(entryId);
      if (!update) {
        return undefined;
      }
      let retirement: "pending" | "failed" | undefined;
      for (const entry of blocked) {
        if (entry.pluginId === entryId && entry.retirement.state !== "retired") {
          retirement = entry.retirement.state;
          if (retirement === "failed") {
            break;
          }
        }
      }
      const reason =
        update.status === "waiting"
          ? "Waiting for active work or cleanup to finish"
          : update.status === "manual"
            ? "Automatic reload is off. Reload the plugin after active work finishes"
            : retirement === "failed" || update.runningVersion === update.installedVersion
              ? retirement === "pending"
                ? "New version published. Wait for previous cleanup to finish"
                : retirement === "failed"
                  ? "Previous cleanup failed. Restart the Gateway before retrying"
                  : "New version published with errors. Check plugin diagnostics and reload after correcting the problem"
              : "Update failed to start. Check the plugin before retrying";
      return {
        owner: update.owner,
        status: update.status,
        installedVersion: update.installedVersion,
        runningVersion: update.runningVersion,
        message: `${id}: ${reason}. Installed: ${update.installedVersion}. Running: ${update.runningVersion}.`,
      };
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
      reloadStatus = failedIds.size
        ? {
            phase: "failed",
            pluginIds: [...failedIds].toSorted(),
            reason:
              "Plugin activation or recovery failed. Retry openclaw plugins reload <id> after admitted work settles, or restart the Gateway. Inspect the Gateway log for the failure.",
          }
        : undefined;
      if (outcome === "failed" && reloadStatus?.reason) {
        reportFailure?.(reloadStatus.reason);
      }
    },
  };
}
