export type DatabaseEngineInput =
  | Readonly<{
      connection: string;
      schemaPrefix: string;
      connectionEnvKey?: string;
      reader?: Readonly<{
        connection: string;
        maxLagMs: number;
        timeoutMs: number;
        connectionEnvKey?: string;
      }>;
      readOnly?: true;
      serverRecoveryCaptures?: true;
      ownership?: "installation";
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
  effectiveEngines: Readonly<Record<DatabaseEngineFamily, DatabaseEngineId>>;
  postgres?: Exclude<DatabaseEngineInput, undefined>;
}>;
