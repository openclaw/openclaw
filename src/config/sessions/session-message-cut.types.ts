import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import type {
  SessionBranchSwitchMutationResult,
  SessionMessageCutMutationParams,
  SessionMessageCutMutationResult,
} from "./session-accessor.types.js";
import type { SessionNativeBindingParticipants } from "./session-native-binding.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

type SessionMessageCutExpectedState = Pick<SessionEntry, "lifecycleRevision" | "sessionId">;
export type SessionMessageCutPreconditions = {
  sourceRepositoryWorkspaceId?: string;
  assertUpstreamCurrent?: () => void;
  assertForkVisibilityAllowed?: (visibility: SessionEntry["visibility"]) => void;
};

export type SessionMessageCutResult =
  | SessionMessageCutMutationResult
  | SessionBranchSwitchMutationResult
  | { status: "conflict" };

export type SessionMessageCutIntent = {
  canonicalSourceKey: string;
  creationVisibility?: SessionEntry["visibility"];
  creationAccess?: SessionEntry["access"];
  creation?: SessionMessageCutMutationParams["creation"];
  forkWorkspace?: SessionMessageCutMutationParams["forkWorkspace"];
  entryId: string;
  expectedState: SessionMessageCutExpectedState | undefined;
  mode: "fork" | "rewind" | "switch";
  repositoryWorkspaceId?: string;
  settledLocalWorkspace?: {
    worktreeId: string;
    sessionId: string;
    lifecycleRevision: string | null;
    projectionRevision: number;
  };
  sourceKey: string;
  targetKey: string;
};

export type SessionMessageCutPreflight = {
  sessionId: string;
  entry: SessionEntry;
  intent: SessionMessageCutIntent & { mode: "rewind" | "switch" };
  sourceRepositoryWorkspaceId?: string;
};

export type SessionMessageCutCommit = {
  agentId: string;
  intent: SessionMessageCutIntent & { mode: "rewind" | "switch" };
  nativeBindings?: SessionNativeBindingParticipants;
};

export type SessionMessageCutCandidate = {
  kind: "session-message-cut";
  result: SessionMessageCutResult;
  previousSessionIds: string[];
  projectionNeedsReconcile: boolean;
  publication?: SessionEntryReplacementPublication;
};
