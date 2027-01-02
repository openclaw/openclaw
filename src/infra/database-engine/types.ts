export type PostgresReaderInput = Readonly<{
  connection: string;
  maxLagMs: number;
  timeoutMs: number;
  connectionEnvKey?: string;
}>;

export type PostgresOwnerLock = Readonly<{
  key: string;
  database: string;
  pid: number;
  backendStartMicros: string;
}>;

export type DatabaseEngineInput =
  | Readonly<{
      connection: string;
      schemaPrefix: string;
      connectionEnvKey?: string;
      reader?: PostgresReaderInput;
      readOnly?: true;
      serverRecoveryCaptures?: true;
      ownership?: "installation";
      ownerLock?: PostgresOwnerLock;
    }>
  | undefined;
export type DatabaseEngineId = "sqlite" | "postgres";
export type BackupEngine =
  | { engine: "sqlite" }
  | { engine: "postgres"; storeId: string; namespace: string };
export type DatabaseEngineFamily =
  | "state"
  | "agent"
  | "workboard"
  | "logbook"
  | "team-reports"
  | "quarantine"
  | "managed-update"
  | "package-activation";

export type DatabaseEngineSelection = Readonly<{
  writerOperation?: true;
  effectiveEngines: Readonly<Record<DatabaseEngineFamily, DatabaseEngineId>>;
  postgres?: Exclude<DatabaseEngineInput, undefined>;
}>;
