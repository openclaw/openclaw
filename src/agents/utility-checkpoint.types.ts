import type { CheckpointRequest } from "./sessions/compaction/checkpoint.js";

/** Writes a chat's summary with the utility model instead of the chat's own model. */
export type UtilityCheckpointWriter = {
  /** The model that wrote the last reply. */
  route: { provider: string; model: string };
  /** Whether memory notes will be written from the summary. */
  lastingFacts?: boolean;
  createRequest(readHistory: (toolResultMaxChars: number) => Promise<string>): CheckpointRequest;
};
