import type {
  ErrorShape,
  SessionsPatchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { SqliteLifecycleTargetSnapshot } from "../../config/sessions/session-accessor.sqlite-entry-equality.js";
import type { SessionEntryCanonicalReplacement } from "../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import type { SessionPatchTargetIdentity } from "./session-unread-ack.js";
import type {
  SessionPatchArchivePreparation,
  SessionPatchArchiveTarget,
} from "./sessions-patch-archive.types.js";
import type { SessionPatchDiagnostics } from "./sessions-patch-diagnostics.js";
import type { ActiveSessionPermissionChange } from "./sessions-patch-permissions.runtime.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  SessionMutationAuthorization,
} from "./types.js";

export type ArchiveUndoCaller = {
  profileId: string;
  connId: string;
  token?: string;
  assertCurrent: () => void;
};

export type MutationTarget = SessionPatchTargetIdentity & {
  commitGuard: () => ErrorShape | undefined;
};

export type PreparedPatchTarget = SessionPatchArchiveTarget & {
  archivePreparation?: SessionPatchArchivePreparation;
  index: number;
  rowAlreadyPublished?: true;
  targetAgentId: string;
  permissionChange?: ActiveSessionPermissionChange;
  accessProgramChange?: { previous: SessionEntry["cyberAccessProgram"] };
};

export type MutationOutcome =
  | {
      ok: true;
      applied: boolean;
      accessChanged: boolean;
      entry: SessionEntry;
      archiveUndoToken?: string;
    }
  | { ok: false; error: ErrorShape; archivedLabelConflict?: { label: string; keys: string[] } };

export type GroupMutationOperation = {
  replacements?: SessionEntryCanonicalReplacement[];
  archiveReceipts?: Map<string, { token: string; outcome: Extract<MutationOutcome, { ok: true }> }>;
  result: GroupMutationResult;
};

type GroupMutationResult =
  | { kind: "model-catalog" }
  | { kind: "complete"; outcomes: MutationOutcome[] };

export type GroupAdmissionResult =
  | GroupMutationResult
  | { kind: "detached"; snapshot: SqliteLifecycleTargetSnapshot };

export type ExecuteSessionPatchMutationsParams = {
  client: GatewayClient | null;
  canManageCron?: boolean;
  archivedWithParent?: boolean;
  participationOnly?: boolean;
  context: GatewayRequestContext;
  signal?: AbortSignal;
  archiveUndo?: ArchiveUndoCaller;
  deferredSelfSnooze?: ChatRef;
  diagnostics?: SessionPatchDiagnostics;
  operatorAuthority?: Promise<{ authority: AdmittedRunOperatorAuthority } | undefined>;
  followSharingRegistration?: SessionMutationAuthorization["followRegistration"];
  readSessionSharing?: SessionMutationAuthorization["readTargetSharing"];
  onResponseBaseline?: (json: string | undefined) => void;
  onLabelCommitted?: () => void;
  onCreatedSessionCommitted?: SessionMutationAuthorization["recordCreatedSession"];
  patch: Omit<SessionsPatchParams, keyof SessionPatchTargetIdentity>;
  targets: readonly MutationTarget[];
};
