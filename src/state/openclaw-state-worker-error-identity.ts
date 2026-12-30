import { DuplicateAgentError } from "../agents/agent-create-error.js";
import { AuthProfileStoreUnreadableError } from "../agents/auth-profiles/store-unreadable-error.js";
import { McpOAuthStoreCorruptionError } from "../agents/mcp-oauth-store-error.js";
import { SandboxStateOwnerRequiredError } from "../agents/sandbox/state-owner-path.js";
import { WorkspaceAliasRepointedError } from "../agents/workspace-state-identity.js";
import {
  SessionWorktreeLifecycleError,
  SessionWorktreeSourceChangedError,
  WorktreeRemovalContentionError,
  WorktreeRemovalLockError,
} from "../agents/worktrees/errors.js";
import {
  SessionGoalOperationError,
  type SessionGoalOperationErrorCode,
} from "../config/sessions/goals-operations.types.js";
import { SessionCanonicalKeyMigrationRequiredError } from "../config/sessions/session-canonical-key-error.js";
import {
  SessionEntryLifecycleUpsertConflictError,
  SqliteSessionMutationConflictError,
  SqliteTranscriptMutationConflictError,
} from "../config/sessions/session-mutation-conflict-error.js";
import { SessionPendingInputCustodyError } from "../config/sessions/session-pending-input-custody-error.js";
import { SessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-unavailable.js";
import { SessionTranscriptReadFenceError } from "../config/sessions/session-transcript-read-fence-error.js";
import {
  parseTranscriptAppendRefusal,
  type TranscriptAppendRefusal,
  SessionTranscriptWriterClaimReboundError,
} from "../config/sessions/session-transcript-writer-claim-error.js";
import { ModelAccountConnectAuthorityError } from "../gateway/model-account-connect-errors.js";
import { WorkerSessionAlreadyAttachedError } from "../gateway/worker-environments/session-attachment.js";
import {
  GatewayStateOwnerContentionError,
  StateDatabaseAccessError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseMaintenanceScopeError,
  StateDatabaseOfflineMaintenanceError,
} from "../infra/gateway-state-owner-errors.js";
import { SqliteJsonlReadBudgetExceededError } from "../infra/sqlite-jsonl-budget-error.js";
import {
  SqliteCoordinatorError,
  OpenClawStateExternalOwnershipError,
  OpenClawStateOwnershipError,
  OpenClawStateOwnershipMetadataError,
} from "../infra/sqlite-lifecycle-errors.js";
import { SqliteSchemaVersionError } from "../infra/sqlite-user-version.js";
import { StartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import {
  PluginBlobStoreError,
  type PluginBlobStoreErrorCode,
  type PluginBlobStoreOperation,
} from "../plugin-state/plugin-blob-store.types.js";
import {
  PluginStateStoreError,
  type PluginStateStoreErrorCode,
  type PluginStateStoreOperation,
} from "../plugin-state/plugin-state-error.js";
import { SecretStoreValidationError } from "../secrets/store/secret-store-validation-error.js";
import { ModelSelectionLockedError } from "../sessions/model-selection-error.js";
import { SkillUploadRequestError } from "../skills/lifecycle/upload-store-error.js";
import { SkillLibraryError, type SkillLibraryErrorCode } from "../skills/skill-library-error.js";
import {
  ContinuationEffectBlockedError,
  type ContinuationEffectBlockedReason,
} from "./continuation-effect-blocked-error.js";
import { OpenClawAgentDatabaseMediaMigrationRequiredError } from "./openclaw-agent-db-migration-required.js";
import { OpenClawStateDatabaseSchemaMigrationRequiredError } from "./openclaw-state-db-schema-migration-required.js";
import { OpenClawStateLeaseError } from "./openclaw-state-lease-error.js";
import { SessionMetadataUnavailableError } from "./session-metadata-unavailable-error.js";

function messageOnlyErrors<K extends string>(errors: Record<K, new (message: string) => Error>) {
  return errors;
}

const MESSAGE_ONLY_ERRORS = messageOnlyErrors({
  "worktree-source-changed": SessionWorktreeSourceChangedError,
  "model-account-authority": ModelAccountConnectAuthorityError,
  "duplicate-agent": DuplicateAgentError,
  "model-selection-locked": ModelSelectionLockedError,
  "session-canonical-key-migration": SessionCanonicalKeyMigrationRequiredError,
  "session-pending-input-custody": SessionPendingInputCustodyError,
  "session-transcript-read-fence": SessionTranscriptReadFenceError,
  "skill-upload-request": SkillUploadRequestError,
  "state-database-access": StateDatabaseAccessError,
  coordinator: SqliteCoordinatorError,
  ownership: OpenClawStateOwnershipError,
  "newer-schema": SqliteSchemaVersionError,
  "jsonl-read-budget": SqliteJsonlReadBudgetExceededError,
  "range-error": RangeError,
  "syntax-error": SyntaxError,
  "type-error": TypeError,
});

type MessageOnlyErrorIdentity = { type: keyof typeof MESSAGE_ONLY_ERRORS };

function isMessageOnlyErrorIdentity(node: { type?: unknown }): node is MessageOnlyErrorIdentity {
  return typeof node.type === "string" && Object.hasOwn(MESSAGE_ONLY_ERRORS, node.type);
}

type ErrorVariant =
  | MessageOnlyErrorIdentity
  | { type: "aggregate" | "error" }
  | {
      type: "continuation-effect-blocked";
      reason: ContinuationEffectBlockedReason;
      existingOpId?: string;
      pendingActionId?: string;
    }
  | { type: "mcp-oauth-corruption" }
  | { type: "sandbox-state-owner-required" }
  | { type: "state-maintenance-scope" }
  | { type: "session-worktree-owner-mismatch" }
  | { type: "auth-profile-store-unreadable"; databasePath: string }
  | { type: "state-owner-contention"; databasePath: string }
  | { type: "ownership-metadata"; databasePath: string }
  | { type: "state-admission-pending"; databasePath: string; holderPid: number | undefined }
  | {
      type: "state-offline-maintenance";
      databasePath: string;
      holderPid: number | undefined;
      localHolder?: boolean;
    }
  | { type: "external-ownership"; databasePath: string; managerId: string }
  | {
      type: "worktree-removal-contention";
      kind: WorktreeRemovalContentionError["kind"];
      blockedByRun?: WorktreeRemovalContentionError["blockedByRun"];
    }
  | { type: "worktree-removal-lock"; kind: WorktreeRemovalLockError["kind"] }
  | {
      type: "plugin-state";
      stateCode: PluginStateStoreErrorCode;
      operation: PluginStateStoreOperation;
      path: string | undefined;
      owner: { pid: number; threadId: number; version: string };
    }
  | {
      type: "skill-library";
      libraryCode: SkillLibraryErrorCode;
      currentRevision?: string | undefined;
    }
  | { type: "secret-store-validation"; secretCode: SecretStoreValidationError["code"] }
  | { type: "worker-session-already-attached"; sessionId: string; environmentId: string }
  | {
      type: "plugin-blob";
      blobCode: PluginBlobStoreErrorCode;
      operation: PluginBlobStoreOperation;
      path?: string | undefined;
    }
  | {
      type: "workspace-alias-repointed";
      aliasPath: string;
      storedWorkspacePath: string;
      currentWorkspacePath: string;
    }
  | { type: "session-goal-operation"; goalCode: SessionGoalOperationErrorCode }
  | { type: "session-lifecycle-upsert-conflict"; sessionKey: string }
  | {
      type: "session-transcript-writer-claim-rebound";
      refusal?: TranscriptAppendRefusal | undefined;
    }
  | { type: "session-mutation-conflict"; operationLabel: string }
  | { type: "session-transcript-mutation-conflict"; sessionId: string }
  | {
      type: "session-transcript-projection";
      sessionId: string;
      reason: SessionTranscriptProjectionUnavailableError["reason"];
    }
  | {
      type: "session-metadata";
      reason: SessionMetadataUnavailableError["reason"];
      missingTables: string[];
    }
  | {
      type: "state-lease";
      leaseCode: OpenClawStateLeaseError["code"];
      leaseLoss: OpenClawStateLeaseError["loss"];
    }
  | {
      type: "state-migration";
      kind: OpenClawStateDatabaseSchemaMigrationRequiredError["kind"];
      pathname: string;
    }
  | { type: "agent-media-migration"; pathname: string; schemaVersion: number }
  | { type: "maintenance"; kind: StartupMaintenanceRequiredError["kind"] };

type SharedErrorField =
  | "aliasPath"
  | "currentWorkspacePath"
  | "databasePath"
  | "environmentId"
  | "existingOpId"
  | "pendingActionId"
  | "goalCode"
  | "holderPid"
  | "kind"
  | "leaseCode"
  | "leaseLoss"
  | "managerId"
  | "missingTables"
  | "operation"
  | "operationLabel"
  | "owner"
  | "path"
  | "pathname"
  | "reason"
  | "schemaVersion"
  | "secretCode"
  | "sessionId"
  | "sessionKey"
  | "stateCode"
  | "storedWorkspacePath";

type WithSharedErrorFields<T> = T extends unknown
  ? T & { [K in Exclude<SharedErrorField, keyof T>]?: undefined }
  : never;

export type ErrorIdentity = WithSharedErrorFields<ErrorVariant>;

export function identifyError(error: Error): ErrorIdentity {
  if (error instanceof ContinuationEffectBlockedError) {
    return {
      type: "continuation-effect-blocked",
      reason: error.reason,
      existingOpId: error.existingOpId,
      pendingActionId: error.pendingActionId,
    };
  }
  if (error instanceof SandboxStateOwnerRequiredError) {
    return { type: "sandbox-state-owner-required" };
  }
  if (error instanceof AuthProfileStoreUnreadableError) {
    return { type: "auth-profile-store-unreadable", databasePath: error.databasePath };
  }
  if (error instanceof SessionWorktreeLifecycleError && error.reason === "owner-mismatch") {
    return { type: "session-worktree-owner-mismatch" };
  }
  if (error instanceof WorktreeRemovalContentionError) {
    return {
      type: "worktree-removal-contention",
      kind: error.kind,
      ...(error.blockedByRun
        ? {
            blockedByRun: {
              worktreeId: error.blockedByRun.worktreeId,
              pid: error.blockedByRun.pid,
            },
          }
        : {}),
    };
  }
  if (error instanceof WorktreeRemovalLockError) {
    return { type: "worktree-removal-lock", kind: error.kind };
  }
  if (error instanceof PluginStateStoreError) {
    return {
      type: "plugin-state",
      stateCode: error.code,
      operation: error.operation,
      path: error.path,
      owner: { pid: error.owner.pid, threadId: error.owner.threadId, version: error.owner.version },
    };
  }
  if (error instanceof SkillLibraryError) {
    return {
      type: "skill-library",
      libraryCode: error.code,
      ...(error.currentRevision === undefined ? {} : { currentRevision: error.currentRevision }),
    };
  }
  if (error instanceof SecretStoreValidationError) {
    return { type: "secret-store-validation", secretCode: error.code };
  }
  if (error instanceof WorkerSessionAlreadyAttachedError) {
    return {
      type: "worker-session-already-attached",
      sessionId: error.sessionId,
      environmentId: error.environmentId,
    };
  }
  if (error instanceof PluginBlobStoreError) {
    return {
      type: "plugin-blob",
      blobCode: error.code,
      operation: error.operation,
      ...(error.path === undefined ? {} : { path: error.path }),
    };
  }
  if (error instanceof WorkspaceAliasRepointedError) {
    return {
      type: "workspace-alias-repointed",
      aliasPath: error.aliasPath,
      storedWorkspacePath: error.storedWorkspacePath,
      currentWorkspacePath: error.currentWorkspacePath,
    };
  }
  if (error instanceof McpOAuthStoreCorruptionError) {
    return { type: "mcp-oauth-corruption" };
  }
  if (error instanceof SessionGoalOperationError) {
    return { type: "session-goal-operation", goalCode: error.code };
  }
  if (error instanceof SessionEntryLifecycleUpsertConflictError) {
    return { type: "session-lifecycle-upsert-conflict", sessionKey: error.sessionKey };
  }
  if (error instanceof SessionTranscriptWriterClaimReboundError) {
    const refusal = parseTranscriptAppendRefusal(error.cause);
    return {
      type: "session-transcript-writer-claim-rebound",
      ...(refusal ? { refusal } : {}),
    };
  }
  if (error instanceof SqliteSessionMutationConflictError) {
    return { type: "session-mutation-conflict", operationLabel: error.operationLabel };
  }
  if (error instanceof SessionTranscriptProjectionUnavailableError) {
    return {
      type: "session-transcript-projection",
      sessionId: error.sessionId,
      reason: error.reason,
    };
  }
  if (error instanceof SqliteTranscriptMutationConflictError) {
    return { type: "session-transcript-mutation-conflict", sessionId: error.sessionId };
  }
  if (error instanceof SessionMetadataUnavailableError) {
    return {
      type: "session-metadata",
      reason: error.reason,
      missingTables: [...error.missingTables],
    };
  }
  if (error instanceof GatewayStateOwnerContentionError) {
    return { type: "state-owner-contention", databasePath: error.databasePath };
  }
  if (error instanceof StateDatabaseAdmissionPendingError) {
    return {
      type: "state-admission-pending",
      databasePath: error.databasePath,
      holderPid: error.holderPid,
    };
  }
  if (error instanceof StateDatabaseOfflineMaintenanceError) {
    return {
      type: "state-offline-maintenance",
      databasePath: error.databasePath,
      holderPid: error.holderPid,
      localHolder: error.localHolder,
    };
  }
  if (error instanceof StateDatabaseMaintenanceScopeError) {
    return { type: "state-maintenance-scope" };
  }
  if (error instanceof OpenClawStateLeaseError) {
    return { type: "state-lease", leaseCode: error.code, leaseLoss: error.loss };
  }
  if (error instanceof OpenClawStateOwnershipMetadataError) {
    return { type: "ownership-metadata", databasePath: error.databasePath };
  }
  if (error instanceof OpenClawStateExternalOwnershipError) {
    return {
      type: "external-ownership",
      databasePath: error.databasePath,
      managerId: error.managerId,
    };
  }
  if (error instanceof OpenClawStateDatabaseSchemaMigrationRequiredError) {
    return { type: "state-migration", kind: error.kind, pathname: error.pathname };
  }
  if (error instanceof OpenClawAgentDatabaseMediaMigrationRequiredError) {
    return {
      type: "agent-media-migration",
      pathname: error.pathname,
      schemaVersion: error.schemaVersion,
    };
  }
  // SAFETY: Entries retain the literal keys and constructors of this private table.
  for (const [type, ErrorType] of Object.entries(MESSAGE_ONLY_ERRORS) as [
    MessageOnlyErrorIdentity["type"],
    new (message: string) => Error,
  ][]) {
    if (error instanceof ErrorType) {
      return { type };
    }
  }
  if (error instanceof StartupMaintenanceRequiredError) {
    return { type: "maintenance", kind: error.kind };
  }
  return { type: error instanceof AggregateError ? "aggregate" : "error" };
}
export function createError(node: ErrorIdentity & { message: string }): Error {
  if (isMessageOnlyErrorIdentity(node)) {
    const ErrorType = MESSAGE_ONLY_ERRORS[node.type];
    return new ErrorType(node.message);
  }
  switch (node.type) {
    case "continuation-effect-blocked":
      return new ContinuationEffectBlockedError({
        reason: node.reason,
        existingOpId: node.existingOpId,
        pendingActionId: node.pendingActionId,
      });
    case "sandbox-state-owner-required":
      return new SandboxStateOwnerRequiredError();
    case "session-worktree-owner-mismatch":
      return new SessionWorktreeLifecycleError(node.message, "owner-mismatch");
    case "worktree-removal-contention":
      return new WorktreeRemovalContentionError(node.kind, node.message, node.blockedByRun);
    case "worktree-removal-lock":
      return new WorktreeRemovalLockError(node.kind, node.message);
    case "plugin-state":
      return new PluginStateStoreError(node.message, {
        code: node.stateCode,
        operation: node.operation,
        path: node.path,
        owner: node.owner,
      });
    case "skill-library":
      return new SkillLibraryError(node.libraryCode, node.message, node.currentRevision);
    case "secret-store-validation":
      return new SecretStoreValidationError(node.secretCode, node.message);
    case "worker-session-already-attached":
      return new WorkerSessionAlreadyAttachedError(node.sessionId, node.environmentId);
    case "workspace-alias-repointed":
      return new WorkspaceAliasRepointedError(node);
    case "session-goal-operation":
      return new SessionGoalOperationError(node.goalCode, node.message);
    case "session-lifecycle-upsert-conflict":
      return new SessionEntryLifecycleUpsertConflictError(node.sessionKey);
    case "session-mutation-conflict":
      return new SqliteSessionMutationConflictError(node.operationLabel);
    case "session-transcript-projection":
      return new SessionTranscriptProjectionUnavailableError(node.sessionId, node.reason);
    case "session-transcript-mutation-conflict":
      return new SqliteTranscriptMutationConflictError(node.sessionId);
    case "session-transcript-writer-claim-rebound":
      return new SessionTranscriptWriterClaimReboundError(node.refusal);
    case "session-metadata":
      return new SessionMetadataUnavailableError(node.reason, undefined, node.missingTables);
    case "error":
      return new Error(node.message);
    case "mcp-oauth-corruption":
      return new McpOAuthStoreCorruptionError("", "");
    case "aggregate":
      return new AggregateError([], node.message);
    case "auth-profile-store-unreadable":
      return new AuthProfileStoreUnreadableError(node.databasePath);
    case "state-owner-contention":
      return new GatewayStateOwnerContentionError(node.databasePath);
    case "state-admission-pending":
      return new StateDatabaseAdmissionPendingError(
        node.databasePath,
        node.message,
        node.holderPid,
      );
    case "state-offline-maintenance":
      return new StateDatabaseOfflineMaintenanceError(
        node.databasePath,
        node.message,
        node.holderPid,
        node.localHolder,
      );
    case "state-maintenance-scope":
      return new StateDatabaseMaintenanceScopeError("");
    case "ownership-metadata":
      return new OpenClawStateOwnershipMetadataError(node.databasePath, "");
    case "external-ownership":
      return new OpenClawStateExternalOwnershipError(node.databasePath, node.managerId);
    case "plugin-blob":
      return new PluginBlobStoreError(node.message, {
        code: node.blobCode,
        operation: node.operation,
        ...(node.path === undefined ? {} : { path: node.path }),
      });
    case "state-lease":
      return new OpenClawStateLeaseError(node.message, {
        code: node.leaseCode,
        loss: node.leaseLoss,
      });
    case "maintenance":
      return new StartupMaintenanceRequiredError(node.kind, node.message);
    case "state-migration":
      return new OpenClawStateDatabaseSchemaMigrationRequiredError(node.kind, node.pathname);
    case "agent-media-migration":
      break;
  }
  return new OpenClawAgentDatabaseMediaMigrationRequiredError(node.pathname, node.schemaVersion);
}
