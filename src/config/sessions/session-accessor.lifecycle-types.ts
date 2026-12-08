import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import type { OpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { ConversationRouteContext } from "./conversation-route-context.js";
import type { SessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.types.js";
import type { SqliteSessionGenerationClaim } from "./session-accessor.sqlite-generation.types.js";
import type { SessionCreationOperation } from "./session-creation-operation.js";
import type { SessionEntryCommitContext } from "./session-entry-commit-context.js";
import type { SessionResetBoundaryRequest } from "./session-reset-boundary-event.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

/** Reset is an append: an empty transcript needs the caller's workspace for its header. */
export type SessionResetBoundaryWrite = SessionResetBoundaryRequest & {
  /** Caller-prepared identity when a lifecycle consumer must reopen this exact window. */
  boundaryId?: string;
  cwd: string;
};

export type SessionLifecycleArtifactCleanupParams = {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  storePath: string;
  archiveRemovedEntryTranscripts?: boolean;
  /** Preserve explicitly foreign plugin-owned state while retaining ownerless legacy rows. */
  pluginOwnerId?: string;
  sessionKeySegmentPrefix: string;
  /**
   * Foreground helper teardown only: restrict the orphan transcript sweep to
   * the cleanup's own session-key segment. When unset, the shared
   * marker-based reclamation contract applies and orphans outside the entry
   * prefix are still reclaimed.
   */
  scopeOrphanSweepToSessionKeySegmentPrefix?: boolean;
  transcriptContentMarker: string;
  orphanTranscriptMinAgeMs: number;
  nowMs?: number;
};

export type SessionLifecycleArtifactCleanupResult = {
  removedEntries: number;
  archivedTranscriptArtifacts: number;
};

export type SessionLifecycleStoreTarget = {
  canonicalKey: string;
  storeKeys: string[];
};

export type SessionLifecycleArchivedTranscript = {
  /** Canonical SQLite archive identity used for idempotent derived-file publication. */
  generation: string;
  sessionId: string;
  sourcePath: string;
  archivedPath: string;
};

export type ResetSessionEntryLifecycleResult = {
  archivedTranscripts: SessionLifecycleArchivedTranscript[];
  previousEntry?: SessionEntry;
  previousSessionFile?: string;
  previousSessionId?: string;
  nextEntry: SessionEntry;
};

export type ResetSessionEntryLifecycleMutation = Omit<
  ResetSessionEntryLifecycleResult,
  "archivedTranscripts"
>;

export type SessionResetCommitContext = SessionEntryCommitContext & {
  source: { agentId: string; path: string };
};

export type ResetSessionEntryLifecycleParams = {
  creationOperation?: SessionCreationOperation;
  /** Revalidate caller authority before preparation and synchronous reset commit. */
  commitGuard?: () => void;
  /** Preserve legacy rotation archival unless the caller appended an in-log boundary. */
  archivePreviousTranscript?: boolean;
  /** Runs after the persisted entry changes and any requested archival completes. */
  afterEntryMutation?: (
    mutation: ResetSessionEntryLifecycleMutation,
    context: SessionResetCommitContext,
  ) => Promise<void> | void;
  /** Agent owner used to resolve backend transcript artifacts. */
  agentId?: string;
  /** Builds the persisted replacement entry from the current backend row. */
  buildNextEntry: (context: {
    currentEntry?: SessionEntry;
    primaryKey: string;
  }) => Promise<SessionEntry> | SessionEntry;
  /** Atomically append this boundary with the reset entry mutation. */
  resetBoundary?: SessionResetBoundaryWrite;
  /** Explicit store target for SQLite session ownership. */
  storePath: string;
  /** Canonical key plus aliases that identify the logical entry. */
  target: SessionLifecycleStoreTarget;
};

export type DeleteSessionEntryLifecycleResult = {
  archivedTranscripts: SessionLifecycleArchivedTranscript[];
  deleted: boolean;
  expectedEntryMismatch?: true;
  deletedEntry?: SessionEntry;
  deletedSessionId?: string;
};

export type DeleteSessionEntryLifecycleParams = {
  /** Captured host state source; never part of the cloneable deletion plan. */
  env?: NodeJS.ProcessEnv;
  /**
   * Revalidate caller and external lifecycle owners at each synchronous deletion boundary.
   * Must not write the deleting agent database: its Worker may hold the transaction lock.
   */
  commitGuard?: (operation?: RetainedWorkerTransactionAdmission) => void;
  /** Agent owner used to resolve backend transcript artifacts. */
  agentId?: string;
  /** Whether transcript artifacts should be archived/deleted with the entry. */
  archiveTranscript: boolean;
  /** Delete transcript rows without writing an archive artifact. */
  deleteTranscriptWithoutArchive?: boolean;
  /** Full teardown only: delete durable operations sourced from this logical session. */
  deleteDeliveryArtifacts?: boolean;
  /** Optional exact row guard checked under the storage writer lock. */
  expectedEntry?: SessionEntry;
  /** Bind a cross-store handoff to the original physical source at deletion admission. */
  expectedDatabaseIdentity?: OpenClawAgentDatabaseIdentity;
  /** Compare remaining source generations with their verified cross-store handoff. */
  expectedGenerations?: readonly SqliteSessionGenerationClaim[];
  /** Guard logical-node artifacts when planning or committing entry removal. */
  expectedNodeArtifactFingerprint?: string;
  /** Optional provider-run identity guard checked under the storage writer lock. */
  expectedSessionId?: string | null;
  /** Optional owner revision guard checked under the storage writer lock. */
  expectedLifecycleRevision?: string;
  /** Optional persisted revision guard checked under the storage writer lock. */
  expectedUpdatedAt?: number;
  /** Fail when the underlying store cannot confirm a durable write. */
  requireWriteSuccess?: boolean;
  /** Explicit store target for SQLite session ownership. */
  storePath: string;
  /** Canonical key plus aliases that identify the logical entry. */
  target: SessionLifecycleStoreTarget;
};

type SessionEntryLifecycleRemovalBase = {
  sessionKey: string;
  /** Doctor repair only: address a malformed persisted key without normalizing it first. */
  exactStoredKey?: boolean;
  /** Doctor cross-store repair only: copied/archived windows may be removed with the source node. */
  deleteOwnedWindows?: boolean;
  /** Doctor cross-store repair only: delivery aliases copied under the canonical destination key. */
  deliveryCleanupKeys?: readonly string[];
  archiveRemovedTranscript?: boolean;
  /** Omit removal when the transcript changed after the caller's positive classification. */
  expectedTranscriptSnapshot?: SessionStateDeleteSnapshot;
  /** Memory cleanup rechecks message absence at the actor deletion boundary. */
  requiresMissingTranscript?: true;
  expectedSessionId?: string;
  expectedLifecycleRevision?: string;
  expectedUpdatedAt?: number;
};

export type SessionEntryLifecycleRemoval = SessionEntryLifecycleRemovalBase &
  (
    | {
        /** Doctor repair only: compare the rejected hot blob and its detached snapshot revision. */
        expectedRawEntryJson: string;
        expectedSnapshotRevision: number;
        expectedEntry: SessionEntry;
      }
    | {
        expectedRawEntryJson?: never;
        expectedSnapshotRevision?: never;
        expectedEntry?: SessionEntry;
      }
  );

export type SessionEntryLifecycleUpsert = {
  sessionKey: string;
  /** Snapshot these related rows and the current entry's stored parent for the builder. */
  relatedSessionKeys?: readonly string[];
  /** Apply this upsert only when the named removal was projected in the same mutation. */
  requiresRemovalSessionKey?: string;
  /** Authoritative route observation for this write; omitted writes preserve valid evidence. */
  routeContext?: ConversationRouteContext | null;
  resetBoundary?: SessionResetBoundaryWrite;
} & (
  | {
      entry: SessionEntry;
      buildEntry?: never;
    }
  | {
      buildEntry: (context: {
        currentEntry?: SessionEntry;
        readEntry: (sessionKey: string) => SessionEntry | undefined;
        sessionKey: string;
      }) => Promise<SessionEntry | null | undefined> | SessionEntry | null | undefined;
      entry?: never;
    }
);

export type SessionEntryLifecycleMutationResult = {
  beforeCount: number;
  removedEntries: number;
  removedSessionKeys: string[];
  publicShareRevokedKeys?: string[];
  archived: number;
  capArchived?: number;
  modelRunPruned: number;
  pruned: number;
  capped: number;
  archivedTranscriptDirectories: string[];
  afterCount: number;
  artifactCleanupError?: unknown;
};

export type DeletedAgentSessionEntryPurgeParams = {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentId: string;
  storeAgentId: string;
  storePath: string;
};
