import type { TrajectoryEvent } from "./types.js";

export type SqliteTrajectoryRuntimeScope = {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  maxGlobalRuntimeBytes?: number;
  maxRuntimeBytes?: number;
  sessionId: string;
  storePath: string;
  assertCommitAllowed?: () => void;
};

export type SerializedTrajectoryEvent = Pick<TrajectoryEvent, "runId" | "ts"> & {
  type?: string;
  line: string;
};

export type TrajectoryRuntimeWindowFacts = {
  nextSeq: number;
  retainedBytes: number;
};

export type SqliteTrajectoryRuntimeAppend = Pick<
  SqliteTrajectoryRuntimeScope,
  "sessionId" | "maxRuntimeBytes" | "maxGlobalRuntimeBytes"
> & {
  events: readonly SerializedTrajectoryEvent[];
  /** Facts supplied by the host inside the existing physical-store writer FIFO. */
  windowFacts?: TrajectoryRuntimeWindowFacts;
  /** The queued prefix exceeded this session's rolling window before admission. */
  discardPrevious?: boolean;
  trajectoryArchiveGuard?: boolean;
};

export type SqliteTrajectoryRuntimeReadScope = Omit<
  SqliteTrajectoryRuntimeScope,
  "assertCommitAllowed" | "maxGlobalRuntimeBytes" | "maxRuntimeBytes"
> & {
  /** Byte budget enforced via SQL before parsing rows; ignored for tail-bounded reads. */
  maxEventBytes?: number;
  /** Row-count budget enforced via SQL before parsing rows; ignored for tail-bounded reads. */
  maxEventCount?: number;
};
