import { withExistingOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import { modelCatalogReadOperations } from "./remote-store.read.worker.js";

export function readRemoteModelCatalog(options: OpenClawStateDatabaseOptions = {}) {
  return withExistingOpenClawStateDatabaseReadOnly(
    ({ db }) => modelCatalogReadOperations["modelCatalog.remote.read"](undefined, db).row,
    options,
  );
}
