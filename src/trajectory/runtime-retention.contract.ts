export const RETENTION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;
export const GLOBAL_MAX_BYTES = 512 * 1024 * 1024;

export type TrajectoryRuntimeRetentionPolicy = {
  maxGlobalRuntimeBytes?: number;
  trajectoryArchiveGuard?: boolean;
};

export type TrajectoryRuntimeRetentionInput = TrajectoryRuntimeRetentionPolicy & {
  sessionId: string;
};
