export type AuditHealthRowOutcome =
  | "accepted"
  | "rejected_full"
  | "rejected_stopped"
  | "rejected_invalid"
  | "acknowledged"
  | "failed"
  | "unconfirmed"
  | "shutdown";

export type AuditHealthGauges = {
  writers: number;
  pendingRequests: number;
  pendingRows: number;
  inFlightRows: number;
  retryingWriters: number;
  oldestPendingMs: number;
  bufferedRunStarts: number;
  pendingRunTerminals: number;
  oldestBufferedStartMs: number;
};

export type DiagnosticAuditHealthFields = AuditHealthGauges & {
  type: "audit.health";
  rows: Record<AuditHealthRowOutcome, number>;
  retrySchedules: number;
  unknownOutcomes: number;
  maintenanceErrors: number;
};
