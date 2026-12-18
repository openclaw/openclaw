import { runExistingOpenClawStateWriteTransaction } from "../state/openclaw-state-db-existing-write.js";
import type { UpdateRunLedgerOptions as LedgerOptions } from "./update-run-codec.js";
import {
  hasStoredUpdateRecovery,
  readUpdateRunRecord as readRun,
} from "./update-run-read.kernel.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import {
  updateRunLedgerSchema as schema,
  updateRunSchemaCompatibility,
} from "./update-run-write.js";

export function captureCompletedUpdateRun(
  runId: string,
  assertCurrent: () => void,
  options: LedgerOptions,
): UpdateRunRecord | undefined {
  assertCurrent();
  return runExistingOpenClawStateWriteTransaction(
    ({ db }) => {
      assertCurrent();
      if (hasStoredUpdateRecovery(db, runId)) {
        return undefined;
      }
      const record = readRun(db, runId, true);
      assertCurrent();
      return record?.status === "succeeded" && record.phase === "finished" ? record : undefined;
    },
    options,
    {
      schemaSql: schema,
      schemaCompatibility: updateRunSchemaCompatibility,
      operationLabel: "update.run",
    },
  );
}
