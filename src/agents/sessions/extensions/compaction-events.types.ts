import type { StreamFn, ThinkingLevel } from "../../runtime/index.js";
import type { CompactionPreparation } from "../compaction/compaction.js";
import type { CompactionEntry, SessionEntry } from "../session-manager.js";

type WarmCompactionSummary = (instructions: string, signal: AbortSignal) => Promise<string>;

export interface SessionBeforeCompactEvent {
  type: "session_before_compact";
  preparation: CompactionPreparation;
  branchEntries: SessionEntry[];
  customInstructions?: string;
  signal: AbortSignal;
  thinkingLevel?: ThinkingLevel;
  streamFn?: StreamFn;
  warmSummary?: WarmCompactionSummary;
}

export interface SessionCompactEvent {
  type: "session_compact";
  compactionEntry: CompactionEntry;
  fromExtension: boolean;
}
