import type { Selectable } from "kysely";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { SessionSourceValidation } from "./session-source-authority.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import type { TranscriptAppendRefusal } from "./session-transcript-writer-claim-error.js";
import type { SqliteExpectedSessionTranscriptTurnResult } from "./session-turn.types.js";

export const SESSION_DETACH_BATCH_SIZE = 8;

export type SessionColdMutationResult = {
  transcriptPublication?: readonly import("./session-transcript-authority.types.js").SessionTranscriptAuthorityReceipt[];
  archivedTranscripts: number;
  externalizedTranscripts: number;
  restored: boolean;
  detachedSessions?: number;
  restorePending?: boolean;
  restoreCleanupRows?: number;
  sweep?: { rows: number; elapsedMs: number; afterSeq?: number; phaseComplete?: true; done?: true };
  sessionKey?: string;
  turnRebound?: SqliteExpectedSessionTranscriptTurnResult;
  refusedSource?: NonNullable<SessionSourceValidation["refusedSource"]>;
  writerRefusal?: TranscriptAppendRefusal;
};

export type SessionColdMaintenanceResult = {
  detachedSessions?: number;
  detachError?: string;
  archivedTranscripts: number;
  externalizedTranscripts: number;
};

export type SessionColdSource = {
  readIdentity: DatabasePathIdentity;
  readCustody?: readonly SessionStoreReadCustody[];
};

export type SessionColdBatchOptions = SessionColdSource & {
  signal?: AbortSignal;
  deferIdlePageReclamation?: boolean;
  databaseOptions: OpenClawAgentDatabaseOptions;
  ownerStorePath: string;
  beforeMs: number;
  detachBeforeMs?: number;
  maxTranscripts: number;
  maxBytes: number;
  assertCurrent?: () => void;
  onCommitted?: (committed: SessionColdMaintenanceResult) => void;
};

export type SessionColdBatchResult = SessionColdMaintenanceResult & {
  detachCandidates?: import("./session-cold-storage-selection.js").SessionDetachmentCandidate[];
  textArchives?: Omit<
    Selectable<DB["session_transcript_cold_archives"]>,
    "archive_blob" | "text_indexed_at"
  >[];
  envelopeBytes: number;
  attemptedTranscripts: number;
};
