import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import type { SessionLifecycleTimestamps } from "./lifecycle.types.js";
import type { PluginHostSessionCleanupStoreParams } from "./plugin-host-cleanup.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import type { SessionParticipantRecord } from "./session-accessor.sqlite-participant-projection.js";
import type {
  SessionEntryReplacementSelection,
  SessionEntryReplacementState,
} from "./session-accessor.sqlite-replacement-read.js";
import type {
  SessionEntryListScope,
  SessionEntryReadScope,
  SessionEntrySummary,
  SessionTranscriptRuntimeScope,
  SessionTranscriptRuntimeTarget,
} from "./session-accessor.types.js";
import type { CanonicalSessionReaderContinuation } from "./session-canonical-key.js";
import type { SessionEntryKeySelection } from "./session-entry-key-selection.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type { SessionEntrySnapshotField } from "./session-entry-snapshot-values.js";
import type { SessionMember } from "./session-membership-facts.types.js";
import type {
  SessionSourcePredicate,
  SessionSourcePredicateFacts,
  SessionSourceValidation,
} from "./session-source-authority.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import type { SessionTranscriptAnchorSelection } from "./session-transcript-anchor-read.kernel.js";
import type { SessionTranscriptAnchorFacts } from "./session-transcript-anchor-read.types.js";
import type { SessionColdMetadataWorkerResult } from "./session-transcript-inventory.types.js";
import type { SessionTranscriptWorkerReadError } from "./session-transcript-worker-error.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionEntryReadWorkerInput = {
  kind: "session-entry-read";
  database: { agentId: string; path: string };
  scope: SessionEntryReadScope & { databaseAgentId: string };
  continuation?: CanonicalSessionReaderContinuation;
};

export type SessionEntryReadWorkerResult = {
  kind: "session-entry-read";
  source?: CapturedSessionEntryReadSource & { databaseIdentity: string };
} & (
  | {
      entry: SessionEntry | undefined;
      readError?: never;
      facts?: SessionExactEntriesWorkerResult;
    }
  | { entry: undefined; readError: SessionTranscriptWorkerReadError; facts?: never }
);

export type SessionEntryListWorkerInput = {
  kind: "session-entry-list";
  database: { agentId: string; path: string };
  scope: SessionEntryListScope & {
    afterSessionKey?: string;
    cleanup?: Pick<PluginHostSessionCleanupStoreParams, "mode" | "pluginId" | "sessionKey"> & {
      slotKeys: readonly string[];
    };
    fields?: readonly (keyof SessionEntry)[];
    keySelection?: SessionEntryKeySelection;
    sessionId?: string;
    spawnedBy?: string;
    activeSubagentCandidates?: number;
    promptCacheSince?: number;
    restartRecovery?: true;
  };
  expectedIdentity?: DatabasePathIdentity;
  continuation?: CanonicalSessionReaderContinuation;
  ifRevision?: string;
};

export type SessionEntryListWorkerResult = {
  kind: "session-entry-list";
  entries: SessionEntrySummary[];
  source?: CapturedSessionEntryReadSource & { databaseIdentity: string };
  revision?: string;
  unchanged?: true;
  /** Returned without row payloads for prompt-cache recovery. */
  promptCacheKeys?: string[];
  /** Oldest cron run in the requested logical agent; null means no run rows. */
  nextCronRunUpdatedAt?: number | null;
  nextSessionKey?: string;
  /** Malformed rows quarantined from this page; exact reads still report their key. */
  invalidSessionKeys?: readonly string[];
};

export type SessionExactEntriesWorkerInput = {
  kind: "session-exact-entries";
  database: { agentId: string; path: string };
  readCustody?: readonly SessionStoreReadCustody[];
} & SessionExactEntriesWorkerRequest;

export type SessionExactEntriesWorkerSelection =
  | {
      sessionKeys: readonly string[];
      selection?: never;
      projection?:
        | "full"
        | "sharing"
        | "replacement"
        | "creation"
        | "creation-receipt"
        | "list"
        | "lifecycle"
        | "exact"
        | "worktree";
    }
  | {
      sessionKeys?: never;
      selection: { kind: "session-id"; sessionId: string; orderBy?: "updatedAt" };
      projection: "sharing" | "full";
    }
  | {
      sessionKeys?: never;
      selection: { kind: "children"; parentSessionKeys: readonly string[] };
      projection: "list" | "full";
    }
  | {
      sessionKeys?: never;
      selection:
        | { kind: "session-id-or-key"; sessionIdOrKey: string }
        | { kind: "label"; label: string };
      projection: "list";
    };

export type SessionExactEntriesWorkerRequest = (
  | SessionExactEntriesWorkerSelection
  | {
      sessionKeys: readonly string[];
      selection: {
        kind: "transcript-aliases";
        sessionIds: readonly string[];
      };
      projection: "list";
    }
) & {
  /** Validate current entry and conversation predicates in one reader snapshot. */
  sourceChecks?: SessionSourcePredicate[];
  manualCompact?: { sessionId: string; sources: SessionSourcePredicate[] };
  expectedIdentity?: SessionEntryListWorkerInput["expectedIdentity"];
  /** Omitted retains the complete entry; an empty selection reads metadata only. */
  snapshotFields?: readonly SessionEntrySnapshotField[];
  env: NodeJS.ProcessEnv;
  lifecycleSessionKey?: string;
  /** Reply initialization reads the current row's model parent in this same snapshot. */
  replyInitializationSessionKey?: string;
  includeMembers?: boolean;
  includeParticipantRecords?: boolean;
  includeAuthorization?: boolean;
  /** Admission class only: the transport uses the reserved lane and never sends this field. */
  pointRead?: true;
  /** Inspect authority facts without opening the original SQLite family. */
  preserveSourceArtifacts?: true;
  inspectionSourcePath?: string;
  /** The enclosing inspection retains these private bytes through worker settlement. */
  inspectionSnapshot?: DatabasePathIdentity;
  replacementSelection?: SessionEntryReplacementSelection;
  creationLabel?: string;
  creationDigest?: string;
  continuation?: CanonicalSessionReaderContinuation;
  transcript?: Omit<SessionTranscriptAnchorSelection, "afterSeq" | "includeMessagesForRunId"> & {
    sessionKey: string;
    /** Captured logical owner; the executor still selects the physical database. */
    agentId?: string;
  };
};

/** Bounded foreground facts read through an already admitted session executor. */
export type SessionEntryCohortRequest = Pick<
  SessionExactEntriesWorkerRequest,
  | "snapshotFields"
  | "replyInitializationSessionKey"
  | "includeMembers"
  | "includeParticipantRecords"
  | "lifecycleSessionKey"
  | "transcript"
> & {
  sessionKeys: readonly string[];
  readCustody?: readonly SessionStoreReadCustody[];
  includeAuthProfileSource?: boolean;
  runtimeTarget?: Pick<SessionTranscriptRuntimeTarget, "agentId" | "sessionId" | "sessionKey">;
  includeColdMetadata?: boolean;
  expected?: {
    /** Native incarnation returned by this cohort, independent of the host execution claim. */
    incarnation: string;
    sessions: readonly {
      sessionKey: string;
      sessionId: string;
      lifecycleRevision: string | undefined;
    }[];
  };
};

export type SessionExactEntriesWorkerResult = {
  kind: "session-exact-entries";
  source?: SessionEntryListWorkerResult["source"];
  /** Original copy source, distinct from the private reader's native databaseIdentity. */
  snapshotSource?: NonNullable<SessionEntryListWorkerResult["source"]>;
  entries: SessionEntrySummary[];
  lifecycleTimestamps: SessionLifecycleTimestamps;
  sourceValidation?: SessionSourceValidation;
  manualCompact?: SessionColdMetadataWorkerResult & {
    refusedSource?: { index: number; facts: SessionSourcePredicateFacts };
  };
  pendingArchives?: boolean;
  databaseIdentity?: {
    identity: string;
    incarnation: string;
    filename: string;
    canonicalPath?: string;
    birthtime?: string;
  };
  members?: Record<string, SessionMember[]>;
  participantRecords?: Record<string, SessionParticipantRecord[]>;
  replacement?: SessionEntryReplacementState & { databaseIdentity: string };
  creationReceipt?: {
    receipt: import("./session-creation-operation.js").SessionCreationReceipt;
    entry?: SessionEntry;
  };
  creation?: import("./session-accessor.sqlite-creation-read.js").SessionCreationSnapshot & {
    databaseIdentity: string;
    databasePath: string;
  };
  sharing?: {
    source: { agentId: string; path: string };
    databaseIdentity: string;
    members: Array<{
      sessionKey: string;
      identityIds: string[];
      memberAccess?: Record<string, NonNullable<SessionMember["access"]>>;
    }>;
    placeholders: Array<{ sessionKey: string; sessionId: string }>;
  };
  transcript?: SessionTranscriptAnchorFacts;
};

export type SessionEntryCohortResult = SessionExactEntriesWorkerResult & {
  runtimeTarget?: SessionTranscriptRuntimeTarget;
  coldArchives?: Array<Omit<SessionColdArchive, "archive_blob">>;
  source: NonNullable<SessionExactEntriesWorkerResult["source"]>;
  databaseIdentity: NonNullable<SessionExactEntriesWorkerResult["databaseIdentity"]>;
  authProfileSource?: boolean;
};

export type SessionRuntimeTargetWorkerInput = {
  kind: "session-runtime-target";
  database: { agentId: string; path: string };
  scope: SessionTranscriptRuntimeScope & { agentId: string; storePath: string };
  keyFormat?: "agent-qualified";
  continuation?: CanonicalSessionReaderContinuation;
};

export type SessionRuntimeTargetWorkerResult = {
  kind: "session-runtime-target";
  source?: CapturedSessionEntryReadSource & { databaseIdentity: string };
  target: Awaited<
    ReturnType<
      typeof import("./session-accessor.transcript-target.js").resolveSessionTranscriptRuntimeTarget
    >
  >;
};
