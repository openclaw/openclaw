import type {
  AcpSessionReadCommand,
  AcpSessionReadInput,
} from "../acp/runtime/session-meta-read.types.js";
import type { McpOAuthReadOnlyOperations } from "../agents/mcp-oauth-store.kernel.js";
import type { SubagentRunReadRecord } from "../agents/subagents/registry/subagent-registry-read.types.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import type { ExecutionIdentityInspectionQuery } from "../audit/execution-identity-inspection.types.js";
import type { ChannelIngressReadCommand } from "../channels/message/ingress-queue-read-contract.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronScratchReadCommand } from "../cron/scratch-contract.js";
import type {
  CronRunReceiptCurrentReadCommand,
  CronRunWindowsReadCommand,
} from "../cron/store/run-receipt.types.js";
import type { PlacementGrantReadInput } from "../gateway/operator-approval-placement-grants.read.worker.js";
import type { CronStandingGrantLookupInput } from "../gateway/operator-approval-standing-grants.types.js";
import type { ListTerminalOperatorApprovalsInput } from "../gateway/operator-approval-store.types.js";
import type { LocalWorkspaceManifestInput } from "../gateway/worker-environments/local-workspace-store.types.js";
import type { WorkerPlacementConflictBinding } from "../gateway/worker-environments/placement-read-projection.types.js";
import type { WorkspaceJournalReadCommand } from "../gateway/worker-environments/placement-workspace-journal.types.js";
import type { DevicePairingReadCommand } from "../infra/device-pairing-read.types.js";
import type { PostgresStatementBatch } from "../infra/diagnostic-process-types.js";
import type { PostgresTrace } from "../infra/diagnostic-trace-propagation.js";
import type { GatewayOwnerLeaseIdentity } from "../infra/gateway-owner-lease.types.js";
import type { ConversationRef } from "../infra/outbound/session-binding.types.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import type { SqliteWorkerCommand } from "../infra/sqlite-worker-contract.js";
import type { SqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import type { UpdateRunAdmissionReadCommand } from "../infra/update-run-admission.types.js";
import type { UpdateRunListInput } from "../infra/update-run-read.kernel.js";
import type { PluginBlobReadCommand } from "../plugin-state/plugin-blob-worker-contract.js";
import type { PluginStateReadCommand } from "../plugin-state/plugin-state-worker-contract.js";
import type { AsyncWorkScope } from "../shared/async-work-scope.js";
import type { SkillLibraryReadOnlyOperations } from "../skills/library/selection-read.kernel.js";
import type {
  TranscriptExportCommand,
  TranscriptExportResult,
} from "../transcripts/store-export-contract.js";
import type { TuiLastSessionReadCommand } from "../tui/tui-last-session.contract.js";
import type {
  AgentDatabaseDeletionWorkerSnapshot,
  AgentDeletionJournalPurpose,
} from "./agent-deletion-journal.types.js";
import type {
  GitHubPublicationReceiptTarget,
  RepositoryGitHubPublicationReceiptTarget,
} from "./github-publication-read.types.js";
import type { OpenClawAgentDatabaseRegistryReadResult } from "./openclaw-agent-db-contract.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db-contract.js";
import type {
  RegisteredStateReadCommand,
  RegisteredStateReadResult,
} from "./openclaw-state-read-operation-registry.js";
import type {
  prepareOpenClawStateReadSnapshotSource,
  StateReadSnapshotSource,
} from "./openclaw-state-read-snapshot-source.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import type { OpenClawStateWorkerErrorPayload } from "./openclaw-state-worker-error.js";
import type { RepositoryWorkspaceOwner } from "./session-repository-workspaces.types.js";
import type { UserBackgroundReadCommand } from "./user-background.types.js";
import type { UserProfileAvatarReadCommand } from "./user-profiles-avatar.types.js";
import type {
  UserChannelIdentitySelector,
  CachedGitHubIdentityBinding,
} from "./user-profiles.types.js";

export type OpenClawStateReadSnapshotScope = RetainedReadScope & {
  readSource(): StateReadSnapshotSource | undefined;
  prepareSource?: () => Promise<void>;
  forkSource: Awaited<ReturnType<typeof prepareOpenClawStateReadSnapshotSource>>["forkSource"];
  recoverRollbackJournal: () => void;
  env: NodeJS.ProcessEnv;
  callerSignal?: AbortSignal;
};

export type StateReadScopeOptions = OpenClawStateDatabaseOptions & {
  admissionTimeoutMs?: number;
  allowStartupRollbackRecovery?: true;
  lazy?: boolean;
  preferLiveOwner?: true;
  signal?: AbortSignal;
};

export type OpenClawStateReadLocation = {
  context: OpenClawStateWorkerContext;
  location: string;
  checkFreshAdmission: boolean;
  expectedIdentity?: string;
  snapshotRoot?: string;
  postgresSnapshot?: string;
  checkSnapshotRequirement?: true;
};

export type OpenClawStateReadAuthority = {
  cliAdmissionDeadlineNs?: bigint;
  signal: AbortSignal;
  assertCurrent(this: void): void;
};

export type OpenClawStateReadCommand =
  | TranscriptExportCommand
  | RegisteredStateReadCommand
  | { type: "localWorkspace.manifest"; input: LocalWorkspaceManifestInput }
  | { type: "admit" }
  | { type: "backup.runs" }
  | TuiLastSessionReadCommand
  | ChannelIngressReadCommand
  | { type: "capture.readOnlyEvents"; sessionId: string; limit?: number }
  | { type: "capture.readOnlyBlob"; blobId: string }
  | { type: "deliveryQueue.outbound"; id?: string; mode: "pending" | "unfinished" }
  | {
      type: "deliveryQueue.pendingSessionIds";
      sessionGeneration: { agentId: string; sessionKey: string };
    }
  | {
      type: "deliveryQueue.pendingSessionEntries";
      sessionGeneration: { agentId: string; sessionKey: string };
      ids: readonly string[];
    }
  | { type: "config.snapshot.read" }
  | { type: "templates.inventory" }
  | { type: "gatewayOwnerLease.read"; schemaMaintenance: boolean }
  | AcpSessionReadCommand
  | SqliteWorkerCommand<McpOAuthReadOnlyOperations>
  | { type: "conversationBindings.inspect"; conversation: ConversationRef }
  | DevicePairingReadCommand
  | {
      type: "operatorApprovals.history";
      input: ListTerminalOperatorApprovalsInput;
    }
  | {
      type: "operatorApprovals.pendingSnapshot";
      input: { cursor?: string };
    }
  | {
      type: "operatorApprovals.pending";
      input: Parameters<
        typeof import("../gateway/operator-approval-store.kernel.worker.js").readPendingOperatorApprovalsInDatabase
      >[0];
    }
  | {
      type: "operatorApprovals.prepareReplay";
      input: Parameters<
        typeof import("../gateway/operator-approval-store.kernel.worker.js").readOperatorApprovalReplayInDatabase
      >[0];
    }
  | { type: "operatorApprovals.listCronGrants"; input: { limit?: number } }
  | { type: "operatorApprovals.validateCronGrant"; input: CronStandingGrantLookupInput }
  | { type: "operatorApprovals.placementGrant"; input: PlacementGrantReadInput }
  | PluginBlobReadCommand
  | PluginStateReadCommand
  | { type: "subagents.sessionList" }
  | { type: "subagents.restore" }
  | {
      type: "subagents.runs";
      scope:
        | { kind: "maintenance" }
        | { kind: "session"; sessionKey: string }
        | { kind: "ids"; runIds: readonly string[] }
        | {
            kind: "descendants";
            sessionKeys: readonly string[];
            liveTopology: readonly Pick<
              SubagentRunRecord,
              "childSessionKey" | "requesterSessionKey"
            >[];
          };
    }
  | CronRunReceiptCurrentReadCommand
  | CronRunWindowsReadCommand
  | CronScratchReadCommand
  | { type: "cron.jobNames"; jobIds: string[]; storePath?: string }
  | { type: "cron.quarantine"; storeKey: string }
  | { type: "exec-approvals.read" }
  | SqliteWorkerCommand<SkillLibraryReadOnlyOperations>
  | { type: "agentDatabaseRegistry.read" }
  | {
      type: "agentDatabaseDeletion.snapshot";
      purpose: AgentDeletionJournalPurpose;
      authProbeTempRoot?: string;
    }
  | { type: "agentDeletionJournal.status"; agentId: string }
  | { type: "agentDeletionJournal.retainedIds" }
  | { type: "sessionGroups.snapshot" }
  | { type: "sessionGroups.members"; cfg: OpenClawConfig }
  | { type: "onboardingRecommendations.read"; configKey: string }
  | { type: "userProfiles.reconcile"; profileId: string }
  | { type: "userProfiles.identity"; profileId: string }
  | UserBackgroundReadCommand
  | UserProfileAvatarReadCommand
  | { type: "userProfiles.channelIdentity.list"; profileId: string }
  | { type: "userProfiles.channelIdentity.resolve"; identity: UserChannelIdentitySelector }
  | ({ type: "userProfiles.githubIdentity.cached" } & CachedGitHubIdentityBinding)
  | {
      type: "userProfiles.githubAttribution.resolve";
      profileIds: readonly string[];
      host?: string;
      organizationDefaults?: string;
      githubAvailability?: boolean;
    }
  | { type: "userProfiles.catalog" }
  | {
      type: "userProfiles.catalogIdentity";
      input: import("./user-profile-catalog-identity.read.js").UserProfileCatalogIdentityInput;
    }
  | { type: "userModelAccounts.authorization"; authProfileId: string }
  | { type: "userModelAccounts.links"; profileId: string }
  | { type: "userModelAccounts.summary"; profileId: string; authProfileId: string }
  | { type: "userModelAccounts.selection"; profileId?: string; authProfileId: string }
  | {
      type: "userModelAccounts.catalog";
      selection: import("./user-model-accounts.js").PersonalCatalogSelection;
    }
  | { type: "userPreferences.sessionPins" }
  | { type: "userPreferences.values"; profileIds: readonly string[]; key: string }
  | { type: "userPreferences.read"; profileId: string; keys?: readonly string[] }
  | {
      type: "githubPublication.lifecycle";
      publicationKind: "shared" | "personal";
      requestId: string;
    }
  | { type: "githubPublication.request"; requestId: string }
  | { type: "githubPublication.knownPullRequestUrls"; input: GitHubPublicationReceiptTarget }
  | {
      type: "githubRepository.knownPullRequestUrls";
      input: RepositoryGitHubPublicationReceiptTarget;
    }
  | { type: "audit.run.inspect"; input: ExecutionIdentityInspectionQuery }
  | { type: "updateRuns.get"; runId: string }
  | { type: "updateRuns.list"; input: UpdateRunListInput }
  | { type: "updateRuns.interruptedCandidate" }
  | UpdateRunAdmissionReadCommand
  | { type: "updateRuns.status" }
  | { type: "updateRuns.historyStatus" }
  | { type: "worktrees.cleanupState" }
  | { type: "workerPlacements.changeSnapshot"; profileIds?: string[] }
  | { type: "nodeHost.config" }
  | { type: "cron.store" }
  | { type: "hooks.internal.installs" }
  | { type: "tts.prefsPath" }
  | { type: "voicewake.triggers" }
  | { type: "voicewake.routing" }
  | { type: "operator.channelPolicy" }
  | {
      type: "sessionRepositoryWorkspaces.find";
      owners: readonly RepositoryWorkspaceOwner[];
    }
  | {
      type: "sessionRows.sharedFacts";
      entries: readonly {
        acp?: AcpSessionReadInput;
        worktreeId?: string;
        repositoryWorkspace?: RepositoryWorkspaceOwner & { workspaceId: string };
      }[];
    }
  | { type: "workspace.snapshot"; workspaceDir: string }
  | WorkspaceJournalReadCommand
  | { type: "workers.placementPreservation" }
  | { type: "workers.placementEnvironmentOwner"; environmentId: string }
  | { type: "workers.placementPendingResults"; sessionId?: string }
  | {
      type: "workers.placementProjection";
      sessionIds: readonly string[];
      conflictBindings: readonly WorkerPlacementConflictBinding[];
    };
export type OpenClawStateReadRequest = {
  cliAdmissionDeadlineNs?: bigint | "host";
  postgresTrace?: PostgresTrace;
  context: SqliteWorkerStateContext;
  databasePath: string;
  location: string;
  checkFreshAdmission: boolean;
  expectedIdentity?: string;
  snapshotRoot?: string;
  postgresSnapshot?: string;
  checkSnapshotRequirement?: true;
  exportPostgresSnapshot?: true;
  command: OpenClawStateReadCommand;
};
type ReadResult<Reply> = Reply extends { ok: true } ? Omit<Reply, "ok" | "sourceAdmitted"> : Reply;

export type OpenClawStateReadResult =
  | ReturnType<typeof import("../infra/update-run-status-snapshot.js").readUpdateRunStatusSnapshot>
  | ReadResult<
      ReturnType<
        Awaited<
          ReturnType<typeof import("./openclaw-state-read-handlers.js").prepareOpenClawStateRead>
        >
      >
    >
  | { type: "meetingTranscripts.export"; result: TranscriptExportResult }
  | RegisteredStateReadResult
  | { type: "agentDatabaseDeletion.snapshot"; snapshot: AgentDatabaseDeletionWorkerSnapshot }
  | { type: "localWorkspace.manifest"; snapshot: Uint8Array<ArrayBuffer> }
  | { type: "gatewayOwnerLease.read"; lease: GatewayOwnerLeaseIdentity | undefined }
  | {
      type: "subagents.sessionList";
      runs: Map<string, SubagentRunReadRecord>;
    }
  | {
      type: "subagents.sessionList";
      unavailable: { message: string; error: OpenClawStateWorkerErrorPayload | undefined };
    }
  | { type: "subagents.restore"; count: number };

export type OpenClawStateReadReply = (
  | ({ ok: true; sourceAdmitted: true } & OpenClawStateReadResult)
  | { ok: true; type: "admit" }
  | { ok: true; type: "source.snapshotRequired" }
  | {
      ok: true;
      type: "agentDatabaseRegistry.read";
      sourceAdmitted?: true;
      result: OpenClawAgentDatabaseRegistryReadResult;
    }
  | {
      ok: false;
      sourceAdmitted?: true;
      message: string;
      error: OpenClawStateWorkerErrorPayload | undefined;
    }
) & {
  postgres?: PostgresStatementBatch & { startedAt: number; durationMs: number };
  nativeCleanupFailure?: { error: OpenClawStateWorkerErrorPayload | undefined };
};

export type OpenClawStateReadOutcome =
  | { value: Extract<OpenClawStateReadReply, { ok: true }> }
  | { error: unknown; sourceAdmitted?: boolean };

type OpenClawStateReadPhase = "before-read" | "read" | "unobserved";
export type OpenClawStateReadReceipt = { phase: OpenClawStateReadPhase };
export type OpenClawStateReadOptions = {
  signal?: AbortSignal;
  context?: OpenClawStateWorkerContext;
  current?: boolean;
  live?: true;
  preferIndependentWarmRead?: true;
  snapshotPreparation?: "awaited";
  mapError?: (error: unknown, phase: OpenClawStateReadPhase) => unknown;
} & (
  | {
      onChunk?: (value: unknown) => void;
      onChunkAsync?: never;
    }
  | {
      onChunk?: never;
      onChunkAsync: (value: unknown, signal: AbortSignal) => Promise<void>;
    }
);

export type ReadResource = { close(): Promise<void> };
export type RetainedReadScope = {
  path: string;
  active: boolean;
  work: AsyncWorkScope;
  resources: Set<ReadResource>;
  close(): Promise<void>;
};

export type OpenClawStateReadOnlyDatabase = {
  db: EngineConnection;
  path: string;
};
