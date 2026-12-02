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

// Slot name predates the v2 wire; renaming it would discard cached catalogs.
// It stores whichever wire the configured URL serves. Builds before the v3 default
// (2026.11.5-beta.1 included) already write v2 bytes here; readers pick the parser from
// the stored schemaVersion, so those bytes stay v2 after an upgrade. Those builds cannot
// parse v3 bytes, but they refuse this build's newer state schema before reading them.
// It must never replace the slot read by released v2 clients.
export const REMOTE_MODEL_CATALOG_STATE_KEY = "modelCatalog.remote.v3";
export const PREVIOUS_REMOTE_MODEL_CATALOG_STATE_KEY = "modelCatalog.remote.v2";
// Released v1/v2 snapshots remain readable until this client stores its own.
// Activation still checks source and age; downgrades keep their original slot.
export const LEGACY_REMOTE_MODEL_CATALOG_STATE_KEY = "modelCatalog.remote";

export function readRemoteModelCatalogInDatabase(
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
