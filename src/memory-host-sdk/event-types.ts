import type { MemoryDreamingPhaseName } from "./dreaming-report-types.js";

type MemoryHostEventStorageMetadata = {
  storageTruncated?: true;
};

type MemoryHostRecallRecordedEvent = MemoryHostEventStorageMetadata & {
  type: "memory.recall.recorded";
  timestamp: string;
  query: string;
  resultCount: number;
  results: Array<{
    path: string;
    startLine: number;
    endLine: number;
    score: number;
  }>;
};

type MemoryHostRecallSkippedEvent = MemoryHostEventStorageMetadata & {
  type: "memory.recall.skipped";
  timestamp: string;
  query: string;
  reason: "non-short-term-memory-path";
  eligibleResultCount: number;
  skippedResultCount: number;
  results: Array<{
    path: string;
    startLine: number;
    endLine: number;
    score: number;
    reason: "non-short-term-memory-path";
  }>;
};

type MemoryHostPromotionAppliedEvent = MemoryHostEventStorageMetadata & {
  type: "memory.promotion.applied";
  timestamp: string;
  memoryPath: string;
  applied: number;
  candidates: Array<{
    key: string;
    path: string;
    startLine: number;
    endLine: number;
    score: number;
    recallCount: number;
  }>;
};

type MemoryDreamOutcome = "completed" | "failed";

type MemoryHostDreamCompletedEvent = MemoryHostEventStorageMetadata & {
  type: "memory.dream.completed";
  timestamp: string;
  phase: MemoryDreamingPhaseName;
  outcome?: MemoryDreamOutcome;
  error?: string;
  inlinePath?: string;
  reportPath?: string;
  lineCount: number;
  storageMode: "inline" | "separate" | "both";
};

export type MemoryHostEvent =
  | MemoryHostRecallRecordedEvent
  | MemoryHostPromotionAppliedEvent
  | MemoryHostDreamCompletedEvent;

export type MemoryHostEventRecord = MemoryHostEvent | MemoryHostRecallSkippedEvent;
