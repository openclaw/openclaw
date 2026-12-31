import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type {
  PendingInputSnapshot,
  PendingInputSourceRead,
  PendingInputSourceSnapshot,
  PendingInputStageRead,
} from "./session-pending-input-operations.types.js";

export type RegisteredRunOccurrence = {
  runId: string;
  lifecycleRevision: string;
  createdAt: number;
  endedAt: number;
};

export type Input = {
  kind: "session-pending-input-source";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  input: PendingInputSourceRead & { registeredRun?: RegisteredRunOccurrence };
  source: CapturedSessionEntryReadSource;
};
export type Value = { kind: "session-pending-input-source"; snapshot: PendingInputSourceSnapshot };
export type Reader = (
  input: Omit<Input, "kind" | "database">,
) => Promise<PendingInputSourceSnapshot>;
export type StageInput = {
  kind: "session-pending-input-stage";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  input: PendingInputStageRead;
  source: CapturedSessionEntryReadSource;
};
export type StageValue = {
  kind: "session-pending-input-stage";
  snapshot: PendingInputSnapshot | undefined;
};
export type StageReader = (
  input: Omit<StageInput, "kind" | "database">,
) => Promise<PendingInputSnapshot | undefined>;
