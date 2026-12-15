import type { SqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import type {
  OpenClawDatabaseMaintenanceScope,
  OpenClawStateDatabaseReadAdmission,
} from "./openclaw-state-db-async-lifecycle.js";

export type OpenClawStateWorkerContext = Omit<SqliteWorkerStateContext, "environment"> & {
  environment: {
    OPENCLAW_STATE_DIR: string;
    OPENCLAW_SUPERVISOR_MODE?: "external";
  };
  admission: OpenClawStateDatabaseReadAdmission;
  assertPublicationCurrent?: () => void;
  runInCapturedSchemaScope?: <T>(operation: () => T) => T;
  maintenanceScope?: OpenClawDatabaseMaintenanceScope;
};
