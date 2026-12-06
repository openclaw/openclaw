import type {
  OpenClawStateDatabaseOptions,
  OpenClawStateSchemaReadAdmission,
} from "../state/openclaw-state-db-contract.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import {
  withExistingOpenClawStateDatabaseArtifactPreservingReadOnly,
  withExistingOpenClawStateDatabaseCurrentReadOnly,
} from "../state/openclaw-state-db-readonly.js";
import type {
  OpenClawStateReadOnlyDatabase,
  OpenClawStateReadOptions,
} from "../state/openclaw-state-read.types.js";
import { withEngineStoreAdmission } from "./database-engine/admission-scope.js";

/** Read existing state in place, retaining explicit current-read and legacy catalog admission. */
export function withUpdateRunRead<T>(
  operation: (database: OpenClawStateReadOnlyDatabase) => T,
  options: OpenClawStateDatabaseOptions & Pick<OpenClawStateReadOptions, "current">,
  schemaAdmission?: OpenClawStateSchemaReadAdmission,
): T | undefined {
  if (isStatePostgres()) {
    return withEngineStoreAdmission(() =>
      withExistingOpenClawStateDatabaseCurrentReadOnly(operation, options),
    );
  }
  const read = options.current
    ? withExistingOpenClawStateDatabaseCurrentReadOnly
    : withExistingOpenClawStateDatabaseArtifactPreservingReadOnly;
  return read(operation, options, schemaAdmission);
}
