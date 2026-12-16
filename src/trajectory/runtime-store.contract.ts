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
  windowFacts?: TrajectoryRuntimeWindowFacts;
  discardPrevious?: boolean;
  trajectoryArchiveGuard?: boolean;
  postgresSessionAppend?: true;
};

export type SqliteTrajectoryRuntimeReadScope = Omit<
  SqliteTrajectoryRuntimeScope,
  "assertCommitAllowed" | "maxGlobalRuntimeBytes" | "maxRuntimeBytes"
> & {
  maxEventBytes?: number;
  maxEventCount?: number;
};
