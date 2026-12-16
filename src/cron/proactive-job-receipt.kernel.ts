import { z } from "zod";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { ConfigMachineStateDatabase } from "../state/config-machine-state-row.js";
import { updateConfigMachineStateInDatabase } from "../state/config-machine-state-write.js";
import { readConfigMachineStateRowInDatabase } from "../state/config-machine-state.js";
import type { DefaultProactiveJobReceipt } from "./proactive-job-receipt.types.js";
export type { DefaultProactiveJobReceipt } from "./proactive-job-receipt.types.js";

export function proactiveOptInKey(storeKey: string, jobId: string) {
  return `automation-opt-in:${storeKey}:${jobId}`;
}

export function isProactiveJobMigrationPending(
  receipt: DefaultProactiveJobReceipt | undefined,
  jobId: string,
): boolean {
  return (
    receipt?.phase === "pending" &&
    (receipt.jobId === jobId || receipt.convertedJobIds?.includes(jobId) === true)
  );
}

const DefaultProactiveJobReceiptSchema = z
  .object({
    jobId: z.string().min(1),
    provisionedAtMs: z.number().int().nonnegative(),
    phase: z.enum(["pending", "complete"]),
    heartbeatEnabled: z.boolean().optional(),
    convertedJobIds: z.array(z.string().min(1)).optional(),
  })
  .strict();

function decodeDefaultProactiveJobReceipt(value: unknown): DefaultProactiveJobReceipt | undefined {
  if (value === undefined) {
    return undefined;
  }
  const result = DefaultProactiveJobReceiptSchema.safeParse(value);
  if (!result.success) {
    throw new Error(
      "Invalid default automation cutover receipt; preserve this state and use a known-good backup or manual repair before retrying. Doctor cannot safely reconstruct it. No automation was recreated.",
    );
  }
  return result.data;
}

function defaultProactiveJobReceiptKey(
  storePath: string,
  agentId: string,
): `automation-default:${string}:${string}` {
  return `automation-default:${storePath}:${normalizeAgentId(agentId)}`;
}

export function readDefaultProactiveJobReceiptInDatabase(
  db: EngineConnection,
  storePath: string,
  agentId: string,
): DefaultProactiveJobReceipt | undefined {
  const row = readConfigMachineStateRowInDatabase(
    db,
    defaultProactiveJobReceiptKey(storePath, agentId),
  );
  return decodeDefaultProactiveJobReceipt(row ? JSON.parse(row.value_json) : undefined);
}

export function recordDefaultProactiveJobInDatabase(
  db: EngineConnection,
  storePath: string,
  agentId: string,
  jobId: string,
  nowMs: number,
  phase: DefaultProactiveJobReceipt["phase"] = "complete",
  heartbeatEnabled?: boolean,
): void {
  const previous = readDefaultProactiveJobReceiptInDatabase(db, storePath, agentId);
  if (previous && previous.jobId !== jobId) {
    throw new Error(
      `Agent ${agentId} already has a default automation cutover receipt; resolve the conflicting legacy job with Doctor.`,
    );
  }
  if (!previous || (previous.phase !== "complete" && phase === "complete")) {
    updateConfigMachineStateInDatabase<DefaultProactiveJobReceipt>(
      db,
      defaultProactiveJobReceiptKey(storePath, agentId),
      () => ({
        ...previous,
        jobId,
        provisionedAtMs: previous?.provisionedAtMs ?? nowMs,
        phase,
        ...(!previous && heartbeatEnabled !== undefined ? { heartbeatEnabled } : {}),
      }),
      nowMs,
    );
  }
}

export function recordConvertedProactiveJobInDatabase(
  db: EngineConnection,
  storePath: string,
  agentId: string,
  jobId: string,
): void {
  const receipt = readDefaultProactiveJobReceiptInDatabase(db, storePath, agentId);
  if (!receipt) {
    throw new Error("Missing proactive cutover receipt");
  }
  if (receipt.convertedJobIds?.includes(jobId)) {
    return;
  }
  updateConfigMachineStateInDatabase<DefaultProactiveJobReceipt>(
    db,
    defaultProactiveJobReceiptKey(storePath, agentId),
    () => ({
      ...receipt,
      convertedJobIds: [...(receipt.convertedJobIds ?? []), jobId],
    }),
    Date.now(),
  );
}

export function* defaultProactiveChecksInDatabase(db: EngineConnection, storeKey: string) {
  const prefix = `automation-default:${storeKey}:`;
  const query = getNodeSqliteKysely<ConfigMachineStateDatabase>(db)
    .selectFrom("config_machine_state")
    .select(["state_key", "value_json"])
    .where("state_key", ">=", prefix)
    .where("state_key", "<", `automation-default:${storeKey};`);
  for (const row of executeSqliteQuerySync(db, query).rows) {
    const agentId = row.state_key.slice(prefix.length);
    if (!agentId || agentId.includes(":")) {
      continue;
    }
    const receipt = decodeDefaultProactiveJobReceipt(JSON.parse(row.value_json));
    if (receipt?.phase === "complete") {
      yield { agentId, jobId: receipt.jobId };
    }
  }
}
