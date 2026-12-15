import type { DatabaseFileIdentity } from "../infra/sqlite-worker-identity.js";

export type TrajectoryRuntimeRetentionPolicy = {
  maxGlobalRuntimeBytes?: number;
  trajectoryArchiveGuard?: boolean;
};

export type TrajectoryRuntimeRetentionInput = TrajectoryRuntimeRetentionPolicy & {
  sessionId: string;
};

export function readTrajectoryRuntimeRetentionLease(attachment: unknown): Int32Array {
  if (
    typeof attachment !== "object" ||
    attachment === null ||
    !("trajectoryRetentionLease" in attachment) ||
    !(attachment.trajectoryRetentionLease instanceof SharedArrayBuffer) ||
    attachment.trajectoryRetentionLease.byteLength !== 4
  ) {
    throw new Error("Trajectory retention lease is unavailable");
  }
  return new Int32Array(attachment.trajectoryRetentionLease);
}

export type TrajectoryRuntimeRetentionPlan = {
  cutoff: number;
  maxBytes: number;
  sessionId: string;
  archiveAcknowledgedThrough?: number;
  runs: {
    sessionId: string;
    runId: string | null;
    newest: number;
    bytes: number;
    events: number;
    order: string;
    archiveCursor?: number | null;
  }[];
};

export type TrajectoryRetentionWorkerInput = {
  kind: "trajectory-retention";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  expectedIdentity: DatabaseFileIdentity;
  input: TrajectoryRuntimeRetentionInput;
  now: number;
};
