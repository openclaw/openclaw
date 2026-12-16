import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect } from "vitest";
import { normalizeAgentId } from "../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { hasSessionUsageTables } from "../state/openclaw-agent-session-usage-schema.js";
import {
  readSessionCostUsageRollupRowsInDatabase,
  readSessionCostUsageRollupBodyInDatabase,
  type SessionCostUsageRollupRow,
  type SessionCostUsageRollupSnapshot,
} from "./session-cost-usage-cache.kernel.js";
import { prepareSessionCostUsageRefreshLock } from "./session-cost-usage-cache.sqlite.js";
import { readSessionUsageSourceCheckpointsInDatabase } from "./session-cost-usage-partitions.worker.js";
import {
  decodeUsageCostRollup,
  decodeUsageCostRollupEnvelope,
  encodeUsageCostRollup,
} from "./session-cost-usage-rollup-codec.js";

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

export async function writeLegacyUsageCostRollupForTest(sessionFile: string): Promise<void> {
  const currentRow = expectDefined(
    readSessionCostUsageRollupRows("main").find((row) => row.key === sessionFile),
    "expected current usage rollup",
  );
  const currentRollup = expectDefined(
    readSessionCostUsageRollupEntry(currentRow, "main"),
    "decoded usage rollup",
  );
  currentRollup.version = 4;
  currentRollup.rollup.untimestamped.totals.totalTokens = 9_999;
  for (const bucket of [
    currentRollup.rollup.untimestamped,
    ...Object.values(currentRollup.rollup.buckets),
  ]) {
    bucket.messageCounts.toolCalls = 1;
    bucket.tools = [{ name: "read", count: 1 }];
  }
  const lock = await prepareSessionCostUsageRefreshLock("main");
  const encoded = encodeUsageCostRollup(currentRollup);
  try {
    expect(await lock.acquire()).toBe(true);
    expect(
      await lock.writeRollup([
        {
          rollupId: sessionFile,
          valueJson: Buffer.from(encoded.valueJson),
          blob: encoded.blob,
          updatedAt: currentRow.updatedAt + 1,
        },
      ]),
    ).toBe(true);
  } finally {
    await lock.release();
  }
}

export function readSessionCostUsageRollupEntry(row: SessionCostUsageRollupRow, agentId?: string) {
  const envelope = decodeUsageCostRollupEnvelope(row.valueJson);
  if (!envelope) {
    return undefined;
  }
  const result = withOpenClawAgentDatabaseReadOnly(
    ({ db }) => {
      const body = readSessionCostUsageRollupBodyInDatabase(db, row.key);
      return body
        ? decodeUsageCostRollup(row.valueJson, envelope.pricingFingerprint, body.blob)
        : undefined;
    },
    { agentId: normalizeAgentId(agentId) },
  );
  return result.found ? result.value : undefined;
}
