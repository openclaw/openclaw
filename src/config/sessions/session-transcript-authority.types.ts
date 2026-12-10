import type { SessionRowAssistantMessageUpdate } from "../../gateway/session-row-transcript-preview.js";
import type { SqliteCommitReceipt } from "../../infra/sqlite-commit-receipt.js";
import type { SessionTranscriptTerminalModel } from "../../sessions/transcript-terminal-model.js";
import type { SessionEntryPublicationSource } from "./session-accessor.sqlite-entry-cache.types.js";
import type { SessionActorTranscriptRow } from "./session-actor-bounded-history.js";
import type { SessionActorHotState } from "./session-actor-state.types.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";

/** Committed context facts, optionally carrying a resident actor's exact metadata rewrite. */
export type SessionTranscriptAuthority = SessionTranscriptContextVersion & {
  sessionId: string;
  sessionKey: string;
  leafEventId: string | null;
  indexedSeq: number | null;
  activeMessageCount: number | null;
  needsRebuild: number | null;
  /** The projection writer established all rows, including context eligibility. */
  projectionReady?: true;
  /** Every mutation covered by this receipt extended or kept the searchable projection intact. */
  forwardSearchAppend?: true;
  /** The mutation owner deleted or rewrote admitted content, certified without a summary watermark. */
  destructiveRewrite?: true;
  hasMessages?: boolean;
  /** Absent needs a tail lookup; null is a known empty bounded preview. */
  lastMessagePreview?: string | null;
  lastAssistantMessage?: SessionRowAssistantMessageUpdate;
  terminalModel?: SessionTranscriptTerminalModel | null;
  /** This committed rewrite changed only raw rows at or after firstChangedSeq. */
  unchangedPrefix?: { previousGeneration: string; firstChangedSeq: number };
  actorRewrite?: {
    before: SessionTranscriptContextVersion;
    postimage: SessionActorHotState;
    rows: SessionActorTranscriptRow[];
  };
};
export type SessionTranscriptAuthorityReceipt = SqliteCommitReceipt<
  SessionTranscriptAuthority,
  SessionEntryPublicationSource
>;
