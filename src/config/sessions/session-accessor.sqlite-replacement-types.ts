import type { LegacyOpenClawIdMemberRoleImport } from "../../gateway/openclaw-id/member-source-role-import.js";
import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import type { ResolvedSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import type {
  SessionEntryMaintenanceInput,
  SessionEntryMaintenancePlan,
} from "./session-accessor.sqlite-lifecycle-types.js";
import type {
  SessionEntryCommitContext,
  SessionEntryReplacement,
  TranscriptEvent,
} from "./session-accessor.types.js";
import type { SessionCreationOperation } from "./session-creation-operation.js";
import type { SessionOwnerAssignment } from "./session-entry-provenance.js";
import type { SessionEntrySnapshotField } from "./session-entry-snapshot-values.js";
import type { SessionNativeBindingParticipants } from "./session-native-binding.types.js";
import type { SessionSourcePredicate } from "./session-source-authority.js";
import type { SessionEntry } from "./types.js";

export type ReplacementDatabaseOptions = OpenClawAgentDatabaseOptions & { path: string };

export type SqliteSessionEntryReplacement = SessionEntryReplacement & {
  previousSessionKeys?: readonly string[];
  archiveUndo?: import("./session-archive-undo.js").SessionArchiveUndoIntent;
  accessMutation?: boolean;
};

export type SessionEntryReplacementCommit = {
  memberSourceRoleImport?: LegacyOpenClawIdMemberRoleImport;
  creationOperation?: SessionCreationOperation;
  fieldPatch?: {
    fields: readonly (keyof SessionEntry)[];
    guardFields: readonly (keyof SessionEntry)[];
    snapshotFields?: readonly SessionEntrySnapshotField[];
  };
  sources?: SessionSourcePredicate[];
  nativeBindings?: SessionNativeBindingParticipants;
  expectedRows: Map<string, ResolvedSessionEntryRow>;
  labelOwnerKeys: string[];
  includeLabelOwners?: string;
  labelClaim?: { sessionKey: string; label: string };
  preparedTranscript?: {
    sessionKey: string;
    sessionId: string;
    events: readonly TranscriptEvent[];
  };
  validationKeys: string[];
  skipChangedExactRows?: true;
  replacements: SqliteSessionEntryReplacement[];
  checkPendingArchiveRecovery?: boolean;
  consumePendingReset?: boolean;
  maintenance?: SessionEntryMaintenanceInput;
  ownerAssignment?: { sessionKey: string; owner: SessionOwnerAssignment };
};

export type SessionEntryReplacementCommitted = {
  patchDiffBaselines?: SessionEntryReplacementPublication["patchDiffBaselines"];
  pendingArchiveRecovery: boolean;
  previous: Map<string, SessionEntry>;
  current: Map<string, SessionEntry>;
  maintenancePlans: SessionEntryMaintenancePlan[];
  membershipInvalidatedKeys: string[];
};

export type SessionEntryReplacementCandidate = {
  kind: "session-entry-replacements";
  result: Pick<SessionEntryReplacementCommitted, "maintenancePlans">;
  publication: SessionEntryReplacementPublication;
};

export type SessionEntryWorkerLifecycle<T = unknown> = {
  identityAgentId: string;
  onResult?: (value: T | undefined) => void;
  beforeCommit?: (
    publication: SessionEntryReplacementPublication,
    operation: RetainedWorkerTransactionAdmission,
  ) => void;
  afterCommitted?: (context: SessionEntryCommitContext) => Promise<void>;
  onLifecycleCommitted?: (pendingArchiveRecovery: boolean) => void;
  onCommittedEntries?: (
    entries: ReadonlyMap<string, SessionEntry>,
    patchDiffBaselines?: SessionEntryReplacementPublication["patchDiffBaselines"],
  ) => void;
};
