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

export type SessionResetBoundaryWrite = SessionResetBoundaryRequest & {
  boundaryId?: string;
  cwd: string;
};

export type SessionLifecycleArtifactCleanupParams = {
  agentId?: string;
  /** Captured caller environment for state-owner resolution across async lazy loading. */
  env?: NodeJS.ProcessEnv;
  storePath: string;
  archiveRemovedEntryTranscripts?: boolean;
  pluginOwnerId?: string;
  sessionKeySegmentPrefix: string;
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
  commitGuard?: () => void;
  /** Captured caller environment for state-owner resolution across async lazy loading. */
  env?: NodeJS.ProcessEnv;
  archivePreviousTranscript?: boolean;
  afterEntryMutation?: (
    mutation: ResetSessionEntryLifecycleMutation,
    context: SessionResetCommitContext,
  ) => Promise<void> | void;
  agentId?: string;
  buildNextEntry: (context: {
    currentEntry?: SessionEntry;
    primaryKey: string;
  }) => Promise<SessionEntry> | SessionEntry;
  resetBoundary?: SessionResetBoundaryWrite;
  storePath: string;
  target: SessionLifecycleStoreTarget;
};

export type DeleteSessionEntryLifecycleResult = {
  archivedTranscripts: SessionLifecycleArchivedTranscript[];
  deleted: boolean;
  expectedEntryMismatch?: true;
  deletedEntry?: SessionEntry;
  deletedSessionId?: string;
  historyPending?: true;
};

export type DeleteSessionEntryLifecycleParams = {
  env?: NodeJS.ProcessEnv;
  commitGuard?: (operation?: RetainedWorkerTransactionAdmission) => void;
  agentId?: string;
  archiveTranscript: boolean;
  deleteTranscriptWithoutArchive?: boolean;
  reclaimColdWithoutArchive?: true;
  deleteDeliveryArtifacts?: boolean;
  finishHistoryInBackground?: boolean;
  expectedEntry?: SessionEntry;
  expectedDatabaseIdentity?: OpenClawAgentDatabaseIdentity;
  expectedGenerations?: readonly SqliteSessionGenerationClaim[];
  expectedNodeArtifactFingerprint?: string;
  expectedSessionId?: string | null;
  expectedLifecycleRevision?: string;
  expectedUpdatedAt?: number;
  requireWriteSuccess?: boolean;
  storePath: string;
  target: SessionLifecycleStoreTarget;
};

type SessionEntryLifecycleRemovalBase = {
  sessionKey: string;
  exactStoredKey?: boolean;
  deleteOwnedWindows?: boolean;
  deliveryCleanupKeys?: readonly string[];
  archiveRemovedTranscript?: boolean;
  expectedTranscriptSnapshot?: SessionStateDeleteSnapshot;
  requiresMissingTranscript?: true;
  expectedSessionId?: string;
  expectedLifecycleRevision?: string;
  expectedUpdatedAt?: number;
};

export type SessionEntryLifecycleRemoval = SessionEntryLifecycleRemovalBase &
  (
    | {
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
  relatedSessionKeys?: readonly string[];
  requiresRemovalSessionKey?: string;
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
  maintenanceError?: Error;
  artifactCleanupError?: unknown;
};

export type DeletedAgentSessionEntryPurgeParams = {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentId: string;
  storeAgentId: string;
  storePath: string;
};
