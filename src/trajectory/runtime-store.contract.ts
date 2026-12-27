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
  expired?: { from: number; through: number; bytes: number };
  /** Set when the archive guard left a UTF-8 log over its limit with nothing left to remove. */
  archiveHold?: {
    acknowledgedThrough: number;
    limit: number;
    runBytes: Map<string | null, number>;
  };
};

export type SqliteTrajectoryRuntimeAppend = Pick<
  SqliteTrajectoryRuntimeScope,
  "sessionId" | "maxRuntimeBytes" | "maxGlobalRuntimeBytes"
> & {
  postgresSessionKey?: readonly string[];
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
