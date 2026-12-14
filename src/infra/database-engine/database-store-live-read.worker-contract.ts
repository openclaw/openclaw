import type { DatabaseStoreDiagnostic } from "./diagnostic-record.js";
import type { BackupEngine } from "./types.js";

export type DatabaseStoreLiveReadOperations = {
  "databaseStore.inspectLive": {
    input: { diagnostic: DatabaseStoreDiagnostic };
    output: { diagnostic: DatabaseStoreDiagnostic; engine: BackupEngine } | undefined;
  };
};
