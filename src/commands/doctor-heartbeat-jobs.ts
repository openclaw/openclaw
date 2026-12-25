import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import { readDefaultProactiveJobReceiptInDatabase } from "../cron/proactive-job-receipt.kernel.js";
import { resolveCronStoreKeyInDatabase } from "../cron/store/paths.js";
import { rowToCronJob } from "../cron/store/row-codec.js";
import type { CronJobReadRow } from "../cron/store/schema.js";
import { CronStoreSelectionRequiredError } from "../cron/store/selection-error.js";
import type { CronStoredJob } from "../cron/types.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";

const LegacyHeartbeatPayloadSchema = z
  .object({
    kind: z.literal("heartbeat"),
    toolsAllow: z.array(z.string()).optional(),
    toolsAllowIsDefault: z.boolean().optional(),
  })
  .strict();

type LegacyHeartbeatJob = Omit<CronStoredJob, "payload"> & {
  payload: z.infer<typeof LegacyHeartbeatPayloadSchema>;
};

export type DoctorCronJob = CronStoredJob | LegacyHeartbeatJob;

export function decodeDoctorHeartbeatJobRows(rows: readonly CronJobReadRow[]): DoctorCronJob[] {
  return rows.flatMap((row): DoctorCronJob[] => {
    const legacyRow =
      row.payload_kind === "heartbeat" || row.declaration_key?.startsWith("heartbeat-task:");
    const definition = safeParseJsonRecord(row.job_json);
    if (!definition) {
      if (legacyRow) {
        throw new Error(
          `Automation ${row.job_id} has invalid stored JSON; its source was retained.`,
        );
      }
      return [];
    }
    const payload = definition.payload;
    if (isRecord(payload) && payload.kind === "heartbeat") {
      const legacyPayload = LegacyHeartbeatPayloadSchema.parse(payload);
      const decoded = rowToCronJob(row, {
        ...definition,
        payload: { ...legacyPayload, kind: "agentTurn", message: "Legacy heartbeat" },
      });
      if (!decoded) {
        throw new Error(`Legacy automation ${row.job_id} is invalid; its source was retained.`);
      }
      return [
        {
          ...decoded,
          payload: {
            ...legacyPayload,
            ...(decoded.payload.toolsAllow ? { toolsAllow: decoded.payload.toolsAllow } : {}),
          },
        },
      ];
    }
    const decoded = rowToCronJob(row, definition);
    if (!decoded && legacyRow) {
      throw new Error(`Automation ${row.job_id} is invalid; its source was retained.`);
    }
    return decoded ? [decoded] : [];
  });
}

export async function readDoctorHeartbeatCutoverReceipt(
  storePath: string,
  agentId: string,
  env: NodeJS.ProcessEnv,
) {
  try {
    return await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
      ({ db }) =>
        readDefaultProactiveJobReceiptInDatabase(
          db,
          resolveCronStoreKeyInDatabase(db, storePath, env),
          agentId,
        ),
      { env },
    );
  } catch (error) {
    if (error instanceof CronStoreSelectionRequiredError) {
      return undefined;
    }
    throw error;
  }
}
