import type { TrajectoryEvent } from "./types.js";

export type SqliteTrajectoryRuntimeScope = {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  maxAgeMs?: number;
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
  "sessionId" | "maxRuntimeBytes" | "maxGlobalRuntimeBytes" | "maxAgeMs"
> & {
  events: readonly SerializedTrajectoryEvent[];
  windowFacts?: TrajectoryRuntimeWindowFacts;
  discardPrevious?: boolean;
};

export type SqliteTrajectoryRuntimeReadScope = Omit<
  SqliteTrajectoryRuntimeScope,
  "assertCommitAllowed" | "maxGlobalRuntimeBytes" | "maxRuntimeBytes"
> & {
  maxEventBytes?: number;
  maxEventCount?: number;
};
