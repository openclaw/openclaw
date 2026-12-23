import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "./openclaw-state-db-readonly.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { readStateSchemaVersionMetadata } from "./openclaw-state-db-schema-version.js";

export function readExistingStateWriterVersion(env: NodeJS.ProcessEnv) {
  return withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }) =>
      tableExists(db, "schema_meta") ? readStateSchemaVersionMetadata(db)?.app_version : undefined,
    { env },
  );
}
