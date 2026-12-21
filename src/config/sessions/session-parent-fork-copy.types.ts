import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";

export type ParentForkInheritedRow =
  | {
      seq: number;
      id?: string;
      parentId?: unknown;
      firstKeptEntryId?: unknown;
    }
  | { event: TranscriptEvent };

export type ParentForkInheritedTranscript = {
  sourceSessionId: string;
  generation: string | null;
  rows: ParentForkInheritedRow[];
};

export type PreparedCreationTranscript = {
  sessionKey: string;
  sessionId: string;
  events: readonly TranscriptEvent[];
  inheritedTranscript?: ParentForkInheritedTranscript;
};
