export type RecoveryCleanupArtifact = {
  kind?: "update-capture" | "displaced-database" | "database-snapshot";
  captureSource?: "update" | "doctor";
  path: string;
  runs: string[];
  bytes: number;
  modifiedAt?: string;
  outcome:
    | "candidate"
    | "verification-required"
    | "protected"
    | "blocked"
    | "removed"
    | "disposed"
    | "failed";
  reason: string;
  detail?: string;
  consequence?: string;
  removedBytes?: number;
};
