import type { ConversationRouteContext } from "./conversation-route-context.js";
import type { trackSessionEntryCacheWrite } from "./session-accessor.sqlite-entry-cache.js";
import type { ResolvedSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import type { bindSessionNode, bindSessionRoot } from "./session-accessor.sqlite-session-row.js";
import type { SessionArchiveUndoIntent } from "./session-archive-undo.js";
import type {
  SessionEntryWindowFacts,
  SessionEntryWindowRow,
} from "./session-entry-window.types.js";
import type {
  SessionEntryWritePostimage,
  SessionEntryWritePostimages,
} from "./session-entry-write-postimage.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionEntryWriteOptions = {
  archiveUndo?: SessionArchiveUndoIntent;
  allowStoredAliases?: boolean;
  /** Set only by the current-row, authorized confidential access owner. */
  accessMutation?: boolean;
  /** Only the personal involvement owner may replace this logical-node state. */
  profileInvolvement?: SessionEntry["profileInvolvement"];
  providerReviewMutation?: boolean;
  shellCallMutation?: boolean;
  authoringPresentationMutation?: boolean;
  canonicalPreviousEntry?: SessionEntry | null;
  canonicalPreviousRow?: ResolvedSessionEntryRow["row"];
  canonicalPreviousWindow?: SessionEntryWindowFacts;
  canonicalPreviousSideTables?: SessionEntryWritePostimage["sideTables"];
  postimages?: SessionEntryWritePostimages;
  consumePendingReset?: boolean;
  preserveVisibility?: boolean;
  publishConversationBinding?: boolean;
  preserveNodeSuggestions?: boolean;
  previousEntry?: SessionEntry | null;
  observeConversation?: boolean;
  routeContext?: ConversationRouteContext | null;
};

export type PreparedSessionEntryWrite = {
  sessionKey: string;
  node:
    | (ReturnType<typeof bindSessionNode> & { legacy_acp_migration_json?: string | null })
    | undefined;
  window:
    | (Omit<ReturnType<typeof bindSessionRoot>, "primary_conversation_id"> & {
        primary_conversation_id: string | null;
        transcript_observed_at: number;
      })
    | undefined;
  windowPostimage: SessionEntryWindowRow;
  setWindowPostimage(postimage: SessionEntryWindowRow): void;
  batchable: boolean;
  write(): ReturnType<typeof trackSessionEntryCacheWrite>;
  publish(writeGeneration: ReturnType<typeof trackSessionEntryCacheWrite>): SessionEntry;
};
