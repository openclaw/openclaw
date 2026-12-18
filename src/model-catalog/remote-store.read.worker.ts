import type { EngineConnection } from "../infra/sql-connection.js";
import { readConfigMachineStateRowInDatabase } from "../state/config-machine-state-row.js";

export type RemoteModelCatalogStoreRow = {
  id: number;
  bundle_json: string;
  generated_at: number;
  min_version: string | null;
  source_url: string;
  etag: string | null;
  last_modified: string | null;
  checked_at: number;
};

export type RemoteModelCatalogSnapshot = Omit<RemoteModelCatalogStoreRow, "id">;

export const REMOTE_MODEL_CATALOG_STATE_KEY = "modelCatalog.remote.v3";
export const PREVIOUS_REMOTE_MODEL_CATALOG_STATE_KEY = "modelCatalog.remote.v2";
export const LEGACY_REMOTE_MODEL_CATALOG_STATE_KEY = "modelCatalog.remote";

function readRemoteModelCatalogInDatabase(
  db: EngineConnection,
): RemoteModelCatalogStoreRow | undefined {
  for (const key of [
    REMOTE_MODEL_CATALOG_STATE_KEY,
    PREVIOUS_REMOTE_MODEL_CATALOG_STATE_KEY,
    LEGACY_REMOTE_MODEL_CATALOG_STATE_KEY,
  ]) {
    const record = readConfigMachineStateRowInDatabase(db, key);
    // SAFETY: These released slots hold the corresponding remote catalog snapshot or null.
    const snapshot = record && (JSON.parse(record.value_json) as RemoteModelCatalogSnapshot | null);
    if (snapshot != null) {
      return { id: 1, ...snapshot };
    }
  }
  return undefined;
}

export const modelCatalogReadOperations = {
  "modelCatalog.remote.read": (_input: undefined, db: EngineConnection) => ({
    type: "modelCatalog.remote.read" as const,
    row: readRemoteModelCatalogInDatabase(db),
  }),
};
