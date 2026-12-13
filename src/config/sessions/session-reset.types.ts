import type {
  ResetSessionEntryLifecycleMutation,
  SessionLifecycleStoreTarget,
  SessionResetBoundaryWrite,
} from "./session-accessor.lifecycle-types.js";
import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import type { SqliteLifecycleTargetSnapshot } from "./session-accessor.sqlite-entry-equality.js";
import type { SessionCreationOperation } from "./session-creation-operation.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionResetCommit = {
  creationOperation?: SessionCreationOperation;
  agentId: string;
  target: SessionLifecycleStoreTarget;
  prepared: SqliteLifecycleTargetSnapshot;
  nextEntry: SessionEntry;
  resetBoundary?: SessionResetBoundaryWrite;
};

export type SessionResetCommitted = {
  kind: "session-reset";
  mutation: ResetSessionEntryLifecycleMutation;
  previousSessionKeys: string[];
  progressCardReset: boolean;
  publicShareRevoked: boolean;
  projectionNeedsReconcile: boolean;
  publication: SessionEntryReplacementPublication;
};

export type ReplySessionInitializationUpsertDescriptor = {
  kind: "reply-initialization";
  expectedRevision: string;
  entry: SessionEntry;
  snapshotEntry?: SessionEntry;
  retiredEntry?: { key: string; entry: SessionEntry };
};
