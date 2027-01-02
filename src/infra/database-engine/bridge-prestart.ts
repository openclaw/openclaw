import { preparePostgresBridge } from "../postgres-sync/bridge-prestart.js";
import { peekSqliteDatabaseAdmissionForPath } from "../sqlite-database-admission.js";
import { postgresWriterAdmission } from "./context.js";
import { postgresPhysicalFactsKey } from "./physical-facts-contract.js";
import { listDatabaseEngineStores } from "./registry.js";
import type { DatabaseEngineSelection } from "./types.js";
import { isPostgresWriterOperation } from "./writer-operation.js";

export function prepareAdmittedPostgresBridge(
  location: string,
  selection: DatabaseEngineSelection | undefined,
  options?: { reuse?: boolean; signal?: AbortSignal },
) {
  if (!selection?.postgres) {
    return undefined;
  }
  const facts = peekSqliteDatabaseAdmissionForPath(location, postgresPhysicalFactsKey);
  if (!facts) {
    return undefined;
  }
  const family = listDatabaseEngineStores().find(
    ({ id }) => id.replaceAll("-", "_") === facts.store,
  );
  if (!family || selection.effectiveEngines[family.id] !== "postgres") {
    return undefined;
  }
  const reader =
    selection.postgres.readOnly && !isPostgresWriterOperation() && !selection.writerOperation
      ? selection.postgres.reader
      : undefined;
  return preparePostgresBridge(
    {
      url: reader?.connection ?? selection.postgres.connection,
      ...(reader ? { readerTimeoutMs: reader.timeoutMs } : {}),
      schema: facts.namespace,
      storeId: facts.storeId,
      reuse: options?.reuse,
      ...(selection.postgres.readOnly ? { readOnly: true } : {}),
      ...postgresWriterAdmission(selection.postgres),
    },
    options?.signal,
  );
}
