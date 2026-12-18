import type { readSqliteDatabaseScopedWriteToken } from "../../infra/sqlite-database-admission.js";
import type { ConversationAuthority } from "./conversation-authority.types.js";
import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import type { SqliteLifecycleTargetSnapshot } from "./session-accessor.sqlite-entry-equality.js";
import type {
  SessionEntryPatchOperation,
  SessionEntryPatchWriteIntent,
} from "./session-entry-patch-operation.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type { SessionTranscriptWatermark } from "./session-history-read.types.js";
import type { SessionLifecyclePatchEffects } from "./session-run-lifecycle-projection.js";
import type {
  SessionSourceAssertion,
  SessionSourcePredicate,
  SessionSourcePredicateFacts,
  SessionSourceTransactionGrant,
} from "./session-source-authority.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionEntryPatchSelection =
  | { kind: "entry"; sessionKey: string; exact: boolean }
  | { kind: "target"; target: { canonicalKey: string; storeKeys: string[] } };

export type SessionEntryPatchGuard = {
  source?: SessionSourceAssertion;
  ensureIdentitySource?: SessionSourceTransactionGrant;
  assertCurrent?: () => void;
  assertMutationAllowed?: () => void;
  conversation?: ConversationAuthority;
  shouldCommitIf?: {
    kind: "transcript";
    sessionId: string;
    generation: string | null;
    leafEntryId: string | null;
  };
};

export type SessionEntryPatchCommit = SessionEntryPatchWriteIntent & {
  selection: SessionEntryPatchSelection;
  prepared: SqliteLifecycleTargetSnapshot;
  sessionKey: string;
  writeBase: SessionEntry;
  next: SessionEntry | undefined;
  operationLabel: "session-entry.patch" | "session-entry-target.patch";
  validateCanonicalKeys: boolean;
  returnEntry?: false;
  retainedEntry?: {
    writeToken: string;
    writeScopes: Parameters<typeof readSqliteDatabaseScopedWriteToken>[1];
  };
  consumePendingReset?: boolean;
  providerReviewMutation?: boolean;
  shouldCommitIf?: SessionEntryPatchGuard["shouldCommitIf"];
  conversation?: SessionEntryPatchGuard["conversation"];
  sources?: SessionSourcePredicate[];
  ensureIdentitySource?: Omit<SessionSourceTransactionGrant, "assertCurrent">;
};

export type SessionEntryPatchCommitted = {
  kind: "session-entry-patch";
  entry?: SessionEntry | null;
  entryDelta?: {
    sessionKey: string;
    values: Array<[string, unknown]>;
    removed: string[];
    returnEntry: boolean;
  };
  applied: boolean;
  lifecycleEffects?: SessionLifecyclePatchEffects;
  publication?: SessionEntryReplacementPublication;
  transcriptPredicate?: {
    sessionId: string;
    watermark: SessionTranscriptWatermark;
  };
  refusedSource?: { index: number; facts: SessionSourcePredicateFacts };
};

export type SessionEntryPatchCommitObserver = (
  entry: SessionEntry,
  transcriptPredicate?: SessionEntryPatchCommitted["transcriptPredicate"],
  lifecycleEffects?: SessionLifecyclePatchEffects,
) => void;

export type SessionEntryPatchReduction = Omit<
  SessionEntryPatchCommit,
  "prepared" | "writeBase" | "next" | keyof SessionEntryPatchWriteIntent
> & {
  operation: SessionEntryPatchOperation;
  terminalCancellation?: {
    source: CapturedSessionEntryReadSource;
    sessionId: string;
    runId: string;
    sessionKey: string;
    lifecycleRevision: string;
    lifecycleGeneration: string;
    activityAlreadyRead?: true;
    sessionTransaction?: true;
  };
  fallbackEntry?: SessionEntry;
  replaceEntry?: boolean;
  preserveActivity?: boolean;
};

export type SessionEntryPatchReceipt = {
  kind: "session-entry-patch-committed";
  transferId: number;
};
