import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { SessionSourceValidation } from "./session-source-authority.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import type { TranscriptAppendRefusal } from "./session-transcript-writer-claim-error.js";
import type { SqliteExpectedSessionTranscriptTurnResult } from "./session-turn.types.js";

export type SessionColdMutationResult = {
  transcriptPublication?: readonly import("./session-transcript-authority.types.js").SessionTranscriptAuthorityReceipt[];
  archivedTranscripts: number;
  externalizedTranscripts: number;
  restored: boolean;
  restorePending?: boolean;
  restoreCleanupRows?: number;
  sweep?: { rows: number; elapsedMs: number; afterSeq?: number };
  sessionKey?: string;
  turnRebound?: SqliteExpectedSessionTranscriptTurnResult;
  refusedSource?: NonNullable<SessionSourceValidation["refusedSource"]>;
  writerRefusal?: TranscriptAppendRefusal;
};

export type SessionColdMaintenanceResult = {
  archivedTranscripts: number;
  externalizedTranscripts: number;
};

export type SessionColdSource = {
  readIdentity: DatabasePathIdentity;
  readCustody?: readonly SessionStoreReadCustody[];
};

export type SessionColdBatchOptions = SessionColdSource & {
  databaseOptions: OpenClawAgentDatabaseOptions;
  ownerStorePath: string;
  beforeMs: number;
  maxTranscripts: number;
  maxBytes: number;
  assertCurrent?: () => void;
  onCommitted?: (committed: SessionColdMaintenanceResult) => void;
};

export type SessionColdBatchResult = SessionColdMaintenanceResult & {
  envelopeBytes: number;
  attemptedTranscripts: number;
};
