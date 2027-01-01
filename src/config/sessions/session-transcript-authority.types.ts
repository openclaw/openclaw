import type { SessionRowAssistantMessageUpdate } from "../../gateway/session-row-transcript-preview.js";
import type { SqliteCommitReceipt } from "../../infra/sqlite-commit-receipt.js";
import type { SessionTranscriptTerminalModel } from "../../sessions/transcript-terminal-model.js";
import type { SessionEntryPublicationSource } from "./session-accessor.sqlite-entry-cache.types.js";
import type { SessionActorTranscriptRow } from "./session-actor-bounded-history.js";
import type { SessionActorHotState } from "./session-actor-state.types.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";

export type SessionTranscriptAuthority = SessionTranscriptContextVersion & {
  sessionId: string;
  sessionKey: string;
  leafEventId: string | null;
  indexedSeq: number | null;
  activeMessageCount: number | null;
  needsRebuild: number | null;
  projectionReady?: true;
  forwardSearchAppend?: true;
  destructiveRewrite?: true;
  hasMessages?: boolean;
  lastMessagePreview?: string | null;
  lastAssistantMessage?: SessionRowAssistantMessageUpdate;
  terminalModel?: SessionTranscriptTerminalModel | null;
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
