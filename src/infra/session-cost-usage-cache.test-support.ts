import { expect } from "vitest";
import { normalizeAgentId } from "../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { hasSessionUsageTables } from "../state/openclaw-agent-session-usage-schema.js";
import {
  readSessionCostUsageRollupRowsInDatabase,
  type SessionCostUsageRollupRow,
  type SessionCostUsageRollupSnapshot,
} from "./session-cost-usage-cache.kernel.js";
import { prepareSessionCostUsageRefreshLock } from "./session-cost-usage-cache.sqlite.js";
import { readSessionUsageSourceCheckpointsInDatabase } from "./session-cost-usage-partitions.worker.js";

export async function pruneUsageCostRollupsForTest(params: {
  agentId: string;
  databasePath?: string;
  liveKeys: ReadonlySet<string>;
  rows: readonly SessionCostUsageRollupSnapshot[];
}): Promise<void> {
  const owner = await prepareSessionCostUsageRefreshLock(params.agentId, params.databasePath);
  try {
    expect(await owner.acquire()).toBe(true);
    await owner.pruneRows(params.rows.filter((row) => !params.liveKeys.has(row.key)));
  } finally {
    await owner.release();
  }
}

export function readSessionCostUsageRollupRows(
  agentId?: string,
  databasePath?: string,
): SessionCostUsageRollupRow[] {
  const result = withOpenClawAgentDatabaseReadOnly(
    ({ db }) => {
      if (hasSessionUsageTables(db)) {
        const checkpoints = readSessionUsageSourceCheckpointsInDatabase(db);
        if (checkpoints && checkpoints.size > 0) {
          const rows = [...checkpoints.entries()]
            .filter(([, cp]) => cp.rollupFacts !== null)
            .map(([key, cp]) => ({
              key,
              valueJson: cp.rollupFacts ?? "",
              updatedAt: cp.updatedAt,
            }))
            .toSorted((left, right) => left.key.localeCompare(right.key));
          if (rows.length > 0) {
            return rows;
          }
        }
      }
      return readSessionCostUsageRollupRowsInDatabase(db);
    },
    { agentId: normalizeAgentId(agentId), ...(databasePath ? { path: databasePath } : {}) },
  );
  return result.found ? result.value : [];
}
