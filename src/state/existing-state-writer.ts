import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "./openclaw-state-db-readonly.js";
import { readStateSchemaVersionMetadata } from "./openclaw-state-db-schema-version.js";

export function readExistingStateWriterVersion(env: NodeJS.ProcessEnv) {
  return withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }) => readStateSchemaVersionMetadata(db)?.app_version,
    { env },
  );
}
