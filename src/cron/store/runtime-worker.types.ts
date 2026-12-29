import type { SessionEntryCurrentSource } from "../../config/sessions/session-entry-current.types.js";
import type { CronConfig } from "../../config/types.cron.js";
import type { LegacyOpenClawIdMemberRoleImport } from "../../gateway/openclaw-id/member-source-role-import.js";
import type {
  OperatorApprovalConsumptionInput,
  OperatorApprovalRecord,
} from "../../gateway/operator-approval-store.types.js";
import type { ExecApprovalsFile } from "../../infra/exec-approvals-core.js";
import type { PluginStateNamespaceReplacement } from "../../plugin-state/plugin-state-store.retention.js";
import type { AgentDeletionRecoveryHoldPredicate } from "../../state/agent-deletion-journal-recovery.kernel.js";
import type { CronJobConfigRevisionResult } from "../config-revision.js";
import type { CronRunLogEntry } from "../run-log-types.js";
import type { CronJobScratchWriteInput, CronJobScratchWriteOutcome } from "../scratch-contract.js";
import type {
  CronNotificationIntent,
  CronNotificationRouting,
  FailureAlertTargetMatches,
} from "../service/notification-intents.js";
import type { CronStreamExecMutation } from "../stream-exec-authority.js";
import type {
  CronCompletionStatus,
  CronFailureNotificationDelivery,
  CronJobExecutionResult,
  CronResolvedDeliveryState,
  CronJob,
  CronRunDiagnostics,
  CronStoreFile,
  CronStoredJob,
} from "../types.js";
import type {
  CronJobMutation,
  CronJobMutationSnapshot,
  CronReauthorizationResult,
} from "./job-mutations.types.js";
import type { CronJobFamilyIdentity } from "./row-codec.js";
import type { CronRunReceiptHandle } from "./run-receipt.types.js";
import type { CronRunRecoveryOutcome } from "./run-recovery.types.js";
import type { CronScheduleMaintenanceOptions } from "./scheduler-actor.types.js";
export type { CronScheduleMaintenanceOptions } from "./scheduler-actor.types.js";

type CronSkippedRunChange =
  | {
      kind: "ownerless";
      proposals: Array<{
        jobId: string;
        enabled: boolean;
        configRevision: string;
        nextRunAtMs?: number;
        lastRunAtMs?: number;
        lastRunStatus?: CronJob["state"]["lastRunStatus"];
      }>;
      scheduleMode?: "advance" | "preserve";
      scheduleOwnershipAtMs?: number;
    }
  | {
      kind: "invalid-manual";
      jobId: string;
      configRevision: string;
      error: string;
      diagnostics?: CronRunDiagnostics;
      scheduleMode: "advance" | "preserve";
    };

export type CronStreamMutationAdmissionFacts = {
  mutation: CronStreamExecMutation;
  unchangedDeclaration: boolean;
  execApprovals?: ExecApprovalsFile;
};

export type CronJobMutationRefusal = { kind: "store-changed" };
export type CronDeferredNoticeMutation = Omit<PluginStateNamespaceReplacement, "entries"> & {
  discard: "all" | readonly string[];
  recover?: ReadonlySet<string>;
};

type CronExternalStreamSource = { scheduleKey: string; identity: string };

export type CronExternalStateChange =
  | {
      kind: "state";
      source: CronExternalStreamSource;
      statePatch: Partial<CronJob["state"]>;
    }
  | { kind: "retire"; source: CronExternalStreamSource; nextIdentity: string }
  | {
      kind: "counters";
      counters: Pick<CronJob["state"], "streamDroppedBatches" | "streamCoalescedBatches">;
    }
  | {
      kind: "failure";
      error: string;
      statePatch: Partial<CronJob["state"]>;
      source?: CronExternalStreamSource;
    }
  | { kind: "review"; review: NonNullable<CronJob["state"]["review"]> };

export type CronRuntimeMutationInputs = {
  "cron.importLegacyMemberSources": LegacyOpenClawIdMemberRoleImport;
  "cron.provisionDefaultProactive": {
    storeKey: string;
    agentId: string;
    planned: CronStoredJob;
    recoveryHoldPredicate?: AgentDeletionRecoveryHoldPredicate;
  };
  "cron.recordSkippedRuns": { storeKey: string; change: CronSkippedRunChange };
  "cron.mutateExternalState": {
    storeKey: string;
    jobId: string;
    change: CronExternalStateChange;
  };
  "cron.writeScratch": CronJobScratchWriteInput & { createdAtMsFallback?: number };
  "cron.mutateJobs": {
    storeKey: string;
    includeConfigRevisions?: boolean;
    streamSecurity?: {
      method: "cron.add" | "cron.update";
      sessionEntryCurrentSource?: SessionEntryCurrentSource;
      checkExecPolicy: boolean;
      approval?: { binding: string; input: Readonly<OperatorApprovalConsumptionInput> };
    };
    jobMutation: CronJobMutation;
    expectedJob?: { id: string; configRevision: string };
    preconditionJob?: CronJob;
    receiptMutation?: {
      jobId: string;
      deferredNotices?: CronDeferredNoticeMutation;
      triggerStateChanged: boolean;
      scheduleChanged: boolean;
    };
    agentId?: string;
  };
  "cron.maintainHistory": Record<string, never>;

  "cron.markDeliveryStarted": {
    storeKey: string;
    handle: CronRunReceiptHandle;
  };
  "cron.finalizeRuns": {
    storeKey: string;
  };
  "cron.removeStaleFamily": {
    storeKey: string;
    family: CronJobFamilyIdentity;
  };
  "cron.scheduleUnowned": {
    storeKey: string;
    options?: CronScheduleMaintenanceOptions;
  };
  "cron.recordFailureAlertOutcome": {
    storeKey: string;
    jobId: string;
    runAtMs: number | undefined;
    alertAtMs: number | undefined;
    notificationId: string | undefined;
    reserveRenewalAtMs?: number;
    outcome:
      | CronFailureNotificationDelivery
      | { rejectedRepairId: string }
      | { missedRenewalId: string };
  };
};

export type CronRunEventPlan = {
  pendingTransientRetry?: boolean;
  outcomeIndex: number;
  job: CronJob;
  nextOccurrenceAtMs?: number;
  renewalOutcomeId?: string;
};

export type CronRunFinalizationOutcome = CronJobExecutionResult & {
  ifEnabledRun?: boolean;
  remainingTimeoutMs?: number;
  errorReason: CronRunLogEntry["errorReason"];
  jobId: string;
  job: CronJob;
  taskRunId?: string;
  completionStatus: CronCompletionStatus;
  deliveryState: CronResolvedDeliveryState;
  startedAt: number;
  endedAt: number;
  runReceipt?: CronRunReceiptHandle;
  executionPending?: boolean;
  activeJobMarker?: {
    jobRemoved?: true;
    scheduleMutated?: true;
    oneShotMoved?: true;
    triggerMutated?: true;
  };
  onceIntervalChangeId?: string;
  onceDisarmBlocked?: boolean;
  request?: {
    runId?: string;
    preserveCadence: boolean;
    scheduleOwnershipAtMs: number;
    releasedRetryAtMs?: number;
    onExitWatcherCompletion?: boolean;
  };
};

type CronScheduleOwnershipFacts = {
  jobId: string;
  active: boolean;
};

export type CronRuntimeMutationContracts = {
  "cron.importLegacyMemberSources": {
    input: LegacyOpenClawIdMemberRoleImport;
    snapshot: Record<string, never>;
    outcome: { storeKeys: string[] };
  };
  "cron.provisionDefaultProactive": {
    input: CronRuntimeMutationInputs["cron.provisionDefaultProactive"];
    snapshot: Record<string, never>;
    outcome: { storeKey: string; created: boolean; job: CronStoredJob | undefined };
  };
  "cron.recordSkippedRuns": {
    input: CronRuntimeMutationInputs["cron.recordSkippedRuns"];
    snapshot: {
      nowMs: number;
      defaultAgentId?: string;
      notificationRouting: CronNotificationRouting;
      cronConfig?: CronConfig;
      ownership: CronScheduleOwnershipFacts[];
    };
    outcome: {
      jobs: CronJob[];
      rejected: CronJob[];
      nowMs: number;
      notifications: CronNotificationIntent[];
      logs: CronRunRecoveryOutcome["logs"];
    };
  };

  "cron.mutateExternalState": {
    input: CronRuntimeMutationInputs["cron.mutateExternalState"];
    snapshot: { nowMs: number; cronConfig?: CronConfig; defaultAgentId?: string };
    outcome: {
      job?: CronJob;
      nowMs: number;
      notifications: CronNotificationIntent[];
      logs: CronRunRecoveryOutcome["logs"];
    };
  };
  "cron.writeScratch": {
    input: CronRuntimeMutationInputs["cron.writeScratch"];
    snapshot: { expectedConfigRevision?: string };
    outcome: CronJobScratchWriteOutcome;
  };
  "cron.mutateJobs": {
    input: CronRuntimeMutationInputs["cron.mutateJobs"];
    snapshot: CronJobMutationSnapshot;
    outcome: {
      store: CronStoreFile;
      configRevisions: Map<string, CronJobConfigRevisionResult>;
      consumedStreamApproval?: OperatorApprovalRecord;
      reauthorization?: CronReauthorizationResult;
      names: Map<string, string | undefined>;
      changed: boolean;
      notifications: CronNotificationIntent[];
      logs: CronRunRecoveryOutcome["logs"];
    };
  };
  "cron.maintainHistory": {
    input: CronRuntimeMutationInputs["cron.maintainHistory"];
    snapshot: { nowMs: number; protectedJobIds: string[] };
    outcome: { reconciled: number; pruned: number; nextSweepAtMs: number | null };
  };

  "cron.markDeliveryStarted": {
    input: CronRuntimeMutationInputs["cron.markDeliveryStarted"];
    snapshot: Record<string, never>;
    outcome: Record<string, never>;
  };
  "cron.finalizeRuns": {
    input: CronRuntimeMutationInputs["cron.finalizeRuns"];
    snapshot: {
      receiptOnly?: boolean;
      lateEffectForRevision?: string;
      userTimezone?: string;
      nowMs: number;
      defaultAgentId?: string;
      cronConfig?: CronConfig;
      failureAlertTargetMatches?: FailureAlertTargetMatches;
      outcomes: CronRunFinalizationOutcome[];
    };
    outcome: {
      changed: boolean;
      upsertedJobs: CronJob[];
      removedJobs: CronJob[];
      eventPlans: CronRunEventPlan[];
      notifications: CronNotificationIntent[];
      logs: CronRunRecoveryOutcome["logs"];
    };
  };
  "cron.removeStaleFamily": {
    input: CronRuntimeMutationInputs["cron.removeStaleFamily"];
    snapshot: Record<string, never>;
    outcome: { removed: number };
  };
  "cron.scheduleUnowned": {
    input: CronRuntimeMutationInputs["cron.scheduleUnowned"];
    snapshot: { nowMs: number };
    outcome: {
      changed: boolean;
      jobs: CronJob[];
      notifications: CronNotificationIntent[];
      logs: CronRunRecoveryOutcome["logs"];
    };
  };
  "cron.recordFailureAlertOutcome": {
    input: CronRuntimeMutationInputs["cron.recordFailureAlertOutcome"];
    snapshot: Record<string, never>;
    outcome: { job?: CronJob; ownerPostSuppressed?: true };
  };
};

export type CronRuntimeMutationType = keyof CronRuntimeMutationInputs;
export type CronRuntimeWorkerOperations = {
  [Type in CronRuntimeMutationType]: {
    input: CronRuntimeMutationInputs[Type] & {
      snapshot: CronRuntimeMutationContracts[Type]["snapshot"];
    };
    output:
      | { outcome: CronRuntimeMutationContracts[Type]["outcome"] }
      | (Type extends "cron.mutateJobs"
          ? {
              mutationRefusal: CronJobMutationRefusal;
            }
          : never);
  };
};
