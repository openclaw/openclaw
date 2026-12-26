import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { isVerifiedFreshFetchSource } from "../config/web-fetch-upgrade-routing.js";
import { withArtifactPreservingStateReads } from "./artifact-preserving-state-reads.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "./openclaw-state-db-readonly.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { readStateSchemaVersionMetadata } from "./openclaw-state-db-schema-version.js";
import { existingPathOrUndefined } from "./openclaw-state-db.paths.js";

export function readExistingStateWriterVersion(env: NodeJS.ProcessEnv) {
  return withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }) =>
      tableExists(db, "schema_meta") ? readStateSchemaVersionMetadata(db)?.app_version : undefined,
    { env },
  );
}

export async function isFreshFirstConfigWrite(
  snapshot: ConfigFileSnapshot,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  stateDir = resolveStateDir(env),
) {
  if (
    snapshot.exists ||
    !snapshot.valid ||
    config.gateway?.mode === "remote" ||
    config.wizard?.lastRunMode === "remote" ||
    config.meta?.migrations?.webFetchProvider ||
    config.tools?.web?.fetch?.provider?.trim() ||
    config.meta?.lastTouchedVersion ||
    config.wizard?.lastRunVersion
  ) {
    return false;
  }
  try {
    if (existingPathOrUndefined(path.join(stateDir, "state", "openclaw.sqlite"))) {
      return false;
    }
    const { discoverDatabases } = await import("./state-upgrade-databases.js");
    const inventory = await withArtifactPreservingStateReads(
      () => discoverDatabases(stateDir, config, env),
      { agentDatabases: true },
    );
    return isVerifiedFreshFetchSource(snapshot, inventory, config);
  } catch {
    return false;
  }
}
