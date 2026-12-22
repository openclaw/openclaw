export type WorkerRetentionPolicy = {
  version: 1;
  ownerBinding: string;
  computeWindowSeconds: number;
};

export type WorkerRetentionOperation = {
  id: string;
  action: "pause" | "resume";
  expectedClaimRevision: string;
};

export type WorkerRetentionObservation = {
  claimRevision: string;
  state: "running" | "suspended" | "transitioning" | "expired" | "unavailable";
  computeExpiresAtMs: number;
  operation?: WorkerRetentionOperation & { phase: "pending" | "observed" };
};

export type WorkerEnvironmentRetention = {
  policy: WorkerRetentionPolicy;
  runtimeReady: boolean;
  operation: WorkerRetentionOperation | null;
  observation: WorkerRetentionObservation | null;
};
