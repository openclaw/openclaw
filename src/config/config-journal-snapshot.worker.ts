import { writeConfigState } from "../state/config-state-write.worker.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import { upsertConfigSnapshotAuditRecordInDatabase } from "./config-journal-snapshot.kernel.js";
import {
  patchConfigHealthEntryInDatabase,
  type ConfigHealthPatch,
} from "./io.health-state.kernel.js";
import type { ConfigHealthEntryBasis } from "./io.health-state.types.js";

export const configSnapshotOperations = {
  "config.health.patch": (
    input: {
      configPath: string;
      patch: ConfigHealthPatch;
      expected: ConfigHealthEntryBasis | null | undefined;
      updatedAtMs: number;
    },
    context,
  ) =>
    writeConfigState(
      context,
      "config_health_entries",
      (db) =>
        patchConfigHealthEntryInDatabase(
          db,
          input.configPath,
          input.patch,
          input.expected,
          input.updatedAtMs,
        ),
      { singleStatement: true },
    ),
  "config.snapshot.upsert": (
    input: Parameters<typeof upsertConfigSnapshotAuditRecordInDatabase>[1],
    context,
  ) =>
    writeConfigState(context, "diagnostic_events", (db) =>
      upsertConfigSnapshotAuditRecordInDatabase(db, input),
    ),
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;
