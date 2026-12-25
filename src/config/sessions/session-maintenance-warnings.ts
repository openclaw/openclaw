import { formatByteSize } from "@openclaw/normalization-core";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { isIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { OpenClawConfig } from "../types.js";
import { withSessionColdStorageInventory } from "./session-cold-storage-targets.js";
import { withSessionHistoryWorkerDatabases } from "./session-transcript-worker-runtime.js";
import { resolveMaintenanceConfigFromInput } from "./store-maintenance.js";

function formatBytes(bytes: number): string {
  return formatByteSize(bytes, {
    style: "iec",
    maxUnit: "tera",
    separator: " ",
    fractionDigits: (_value, unit) => (unit === "byte" ? 0 : 2),
  });
}

export async function readSessionMaintenanceWarnings(
  config: OpenClawConfig,
  signal = getAsyncWorkSignal(),
) {
  const maintenance = resolveMaintenanceConfigFromInput(config.session?.maintenance);
  if (maintenance.mode !== "warn") {
    return undefined;
  }
  const { maxEntries, maxDiskBytes, highWaterBytes } = maintenance;
  try {
    const { result } = await withSessionColdStorageInventory(
      config,
      "status",
      async (inventory, env) => {
        const uniqueStores = new Map(
          inventory.agents.flatMap(({ reads }) =>
            reads
              .filter(
                ({ database, readIdentity }) =>
                  readIdentity.key.startsWith("file:") &&
                  !isIncognitoOpenClawAgentSqlitePath(database.path, {
                    agentId: database.agentId,
                    env,
                  }),
              )
              .map((read) => [read.database.path, read] as const),
          ),
        );
        const stores = [...uniqueStores.values()];
        return withSessionHistoryWorkerDatabases(
          stores.map(({ database, readIdentity, readCustody }) => ({
            ...database,
            env,
            readIdentity,
            readCustody,
          })),
          async (owners) => {
            const warnings: string[] = [];
            for (const [index, { database, target }] of stores.entries()) {
              signal?.throwIfAborted();
              const usage = await owners[index]!.readMaintenanceUsage(
                { env, storePath: target.storePath, measureDisk: maxDiskBytes !== null },
                signal,
              ).catch(() => {
                signal?.throwIfAborted();
                return undefined;
              });
              if (!usage) {
                warnings.push(
                  `${database.agentId}: Session maintenance limits could not be checked. Retry the diagnostic.`,
                );
                continue;
              }
              const { unarchived, diskBytes } = usage;
              const limits: string[] = [];
              if (unarchived > maxEntries) {
                limits.push(
                  `${unarchived} unarchived sessions / cap ${maxEntries} (${unarchived - maxEntries} over). Enforce archives or removes eligible sessions.`,
                );
              }
              if (
                diskBytes != null &&
                maxDiskBytes != null &&
                highWaterBytes != null &&
                diskBytes > maxDiskBytes
              ) {
                limits.push(
                  `${formatBytes(diskBytes)} on disk / budget ${formatBytes(maxDiskBytes)} (${formatBytes(diskBytes - maxDiskBytes)} over). Enforce attempts to reclaim space toward ${formatBytes(highWaterBytes)}.`,
                );
              }
              if (limits.length > 0) {
                warnings.push(
                  `${database.agentId}: ${limits.join(" ")} Warn mode does not apply this cleanup; protected data can keep the store over its limits. Preview without changes: openclaw sessions cleanup --dry-run --enforce --agent ${database.agentId}`,
                );
              }
            }
            return warnings;
          },
        );
      },
      () => signal?.throwIfAborted(),
    );
    return result;
  } catch {
    signal?.throwIfAborted();
    return ["Session maintenance limits could not be checked. Retry the diagnostic."];
  }
}
