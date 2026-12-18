export const GLOBAL_MAX_BYTES = 512 * 1024 * 1024;

export const TRAJECTORY_RUNTIME_RETENTION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;

export type TrajectoryRuntimeRetentionPolicy = {
  maxAgeMs?: number;
  maxGlobalRuntimeBytes?: number;
  trajectoryArchiveGuard?: boolean;
};

export type TrajectoryRuntimeRetentionInput = TrajectoryRuntimeRetentionPolicy & {
  sessionId: string;
};
