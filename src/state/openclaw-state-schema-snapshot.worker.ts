import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { readSqliteIntegrityFileIdentity } from "../infra/sqlite-file-generation.js";
import type { SqliteReadOnlyOperationContext } from "../infra/sqlite-readonly-operation-types.js";
import { withSqliteSourceReadDatabase } from "../infra/sqlite-source-handle.js";
import {
  serializeAgentSchemaInspectionError,
  serializeStateSchemaInspection,
} from "./openclaw-agent-schema-inspection-response.js";
import type { AgentSchemaInspectionSnapshot } from "./openclaw-agent-schema-inspection-worker.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";
import type { StateSchemaInspectionInput } from "./openclaw-state-schema-preflight.js";

export async function inspectStateSchemaSnapshotInProcess(
  snapshot: AgentSchemaInspectionSnapshot,
  input: StateSchemaInspectionInput,
) {
  const { inspectStateDatabaseSchema } = await import("./openclaw-state-schema-preflight.js");
  readSqliteIntegrityFileIdentity(snapshot.pathname, snapshot.identity);
  const inspection = withSqliteSourceReadDatabase(
    snapshot.pathname,
    "snapshot",
    (database) => {
      readSqliteIntegrityFileIdentity(snapshot.pathname, snapshot.identity);
      return inspectStateDatabaseSchema(database, input);
    },
    { timeout: resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS) },
  );
  readSqliteIntegrityFileIdentity(snapshot.pathname, snapshot.identity);
  return inspection;
}

export const stateSchemaSnapshotReadOperations = {
  "stateSchema.inspectSnapshot": async (
    request: {
      input: StateSchemaInspectionInput;
      identity: AgentSchemaInspectionSnapshot["identity"];
    },
    context: SqliteReadOnlyOperationContext,
  ) => {
    try {
      const inspection = await inspectStateSchemaSnapshotInProcess(
        { pathname: context.path, identity: request.identity },
        request.input,
      );
      return { ok: true as const, inspection: serializeStateSchemaInspection(inspection) };
    } catch (error) {
      return { ok: false as const, error: serializeAgentSchemaInspectionError(error) };
    }
  },
};
