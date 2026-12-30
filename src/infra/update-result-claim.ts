import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { readConfigMachineStateRowInDatabase } from "../state/config-machine-state-row.js";
import { writeConfigMachineStateInDatabase } from "../state/config-machine-state-write.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { EngineConnection } from "./sql-connection.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";
import { buildUpdateResultPayload, type UpdateResultPayload } from "./update-result-payload.js";
import type { UpdateRunRecord } from "./update-run-record.js";

const STATE_KEY = "telemetry.updateResults";
const ATTEMPT_INTERVAL_MS = 60 * 60 * 1000;
const RETAINED_RUN_IDS = 16;
const UNREPORTED_REASONS = new Set(["abandoned", "superseded", "owner_required"]);

type ClaimState = { eligible: string[]; attempted: string[]; lastAttemptAt?: number };

function readClaimState(db: EngineConnection): ClaimState | undefined {
  const row = readConfigMachineStateRowInDatabase(db, STATE_KEY);
  const value: unknown = row ? JSON.parse(row.value_json) : undefined;
  if (!isRecord(value) || !isStringArray(value.eligible) || !isStringArray(value.attempted)) {
    return undefined;
  }
  return {
    eligible: value.eligible,
    attempted: value.attempted,
    ...(typeof value.lastAttemptAt === "number" ? { lastAttemptAt: value.lastAttemptAt } : {}),
  };
}

function runBookkeeping<T>(db: EngineConnection, operation: () => T): T | undefined {
  try {
    return runSqliteImmediateTransactionSync(db, operation);
  } catch {
    return undefined;
  }
}

export function admitUpdateResultInTransaction(db: EngineConnection, runId: string): void {
  runBookkeeping(db, () => {
    if (!tableExists(db, "config_machine_state")) {
      return;
    }
    const state = readClaimState(db) ?? { eligible: [], attempted: [] };
    writeConfigMachineStateInDatabase(db, STATE_KEY, {
      ...state,
      eligible: [...state.eligible.filter((id) => id !== runId), runId].slice(-RETAINED_RUN_IDS),
    });
  });
}

export function claimUpdateResultInTransaction(
  db: EngineConnection,
  run: UpdateRunRecord,
): UpdateResultPayload | undefined {
  return runBookkeeping(db, () => {
    if (run.status === "running" || !tableExists(db, "config_machine_state")) {
      return undefined;
    }
    const state = readClaimState(db);
    if (!state?.eligible.includes(run.runId)) {
      return undefined;
    }
    const now = Date.now();
    const eligible = state.eligible.filter((id) => id !== run.runId);
    const payload =
      state.attempted.includes(run.runId) ||
      (state.lastAttemptAt !== undefined && now - state.lastAttemptAt < ATTEMPT_INTERVAL_MS) ||
      (run.reason !== null && UNREPORTED_REASONS.has(run.reason))
        ? undefined
        : buildUpdateResultPayload(run);
    writeConfigMachineStateInDatabase(
      db,
      STATE_KEY,
      payload
        ? {
            eligible,
            attempted: [...state.attempted, run.runId].slice(-RETAINED_RUN_IDS),
            lastAttemptAt: now,
          }
        : { ...state, eligible },
    );
    return payload;
  });
}
