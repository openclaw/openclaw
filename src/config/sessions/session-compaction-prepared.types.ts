import type { CompactionReadCounts } from "./session-compaction-read-counts.types.js";
import type { SessionCompactionPreparation } from "./session-history-read.types.js";
import type { SessionTranscriptHydrationWorkerInput } from "./session-transcript-hydration.types.js";

/** Gateway preflight: session facts and whether the active branch has anything to compact. */
export type SessionPreparedCompactionInput = Omit<
  SessionTranscriptHydrationWorkerInput,
  | "kind"
  | "limits"
  | "transcript"
  | "preparedEntry"
  | "afterSeq"
  | "includeEventJson"
  | "compaction"
> & {
  kind: "compaction-preparation";
  operation: { kind: "preflight"; keepRecentTokens?: number };
};

export type SessionPreparedCompactionValue = {
  kind: "compaction-preparation";
  reads: CompactionReadCounts;
  status: "preflight";
  eventCount: number;
  reason?: "Already compacted" | "Nothing to compact (session too small)";
} & SessionCompactionPreparation;

export type SessionPreparedCompactionWireValue = SessionPreparedCompactionValue;
