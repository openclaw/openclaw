import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type {
  PendingInputRead,
  PendingInputSnapshot,
  PendingInputSourceRead,
  PendingInputSourceSnapshot,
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
export type ReadInput = {
  kind: "session-pending-input-read";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  input: PendingInputRead;
  source: CapturedSessionEntryReadSource;
};
export type ReadValue = {
  kind: "session-pending-input-read";
  snapshot: PendingInputSnapshot | PendingInputSourceSnapshot | undefined;
};
export type PendingInputReader = (
  input: Omit<ReadInput, "kind" | "database">,
) => Promise<PendingInputSnapshot | PendingInputSourceSnapshot | undefined>;
