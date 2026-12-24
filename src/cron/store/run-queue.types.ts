import type { CronEventAdmission } from "../event-source.js";
import type { PluginCommandScheduleHost } from "../plugin-command-schedule.types.js";
import type { CronJob, CronStoredJob } from "../types.js";
import type { CronRunReceiptHandle } from "./run-receipt.types.js";

export type CronRunRequestContext = {
  receiptId: string;
  waitingForReplacement?: true;
  mode: "scheduled" | "force" | "if-enabled" | "on-exit";
  onExitSchedule?: { kind: "on-exit"; command: string; cwd?: string };
  event?: CronEventAdmission;
};

export type CronQueuedRun = {
  job: CronStoredJob;
  runReceipt: CronRunReceiptHandle;
  migrationPending?: boolean;
};
export type CronSkippedRequest = {
  job?: CronJob;
  runReceipt: CronRunReceiptHandle;
  error: string;
  eventInvalidated?: true;
};

export type CronProviderBackoffSnapshot = {
  allowances: { provider: string; slots: number }[];
  charges: { receiptId: string; provider?: string }[];
};

export type CronRunQueueOperations = {
  "cron.requestRuns": {
    input: {
      storeKey: string;
      nowMs: number;
      defaultAgentId?: string;
      requests: Array<
        CronRunRequestContext & {
          jobId: string;
          configRevision: string;
          scheduledSlotMs?: number;
          preserveSchedule?: boolean;
          scheduleOwnershipAtMs?: number;
          requestRunId?: string;
        }
      >;
    };
    output: {
      accepted: CronQueuedRun[];
      rejected: Array<{ jobId: string; receiptId: string; reason: string }>;
    };
  };
  "cron.drainQueue": {
    input: {
      storeKey: string;
      nowMs: number;
      defaultAgentId?: string;
      maxConcurrentRuns: number;
      memoryAllowsExtraRun?: boolean;
      providerBackoff?: CronProviderBackoffSnapshot;
      requests: CronRunRequestContext[];
      schedulingPaused?: boolean;
      preparingAgentIds?: string[];
      busyConversationJobIds?: string[];
      hostProcessId?: string;
      pluginCommandHosts?: PluginCommandScheduleHost[];
    };
    output: {
      launches: CronQueuedRun[];
      preparing: CronQueuedRun[];
      skipped: CronSkippedRequest[];
      promotedReceiptIds?: string[];
    };
  };
  "cron.cancelRequests": {
    input: {
      storeKey: string;
      receiptIds: string[];
      nowMs: number;
      reason: string;
      status?: "skipped" | "superseded";
    };
    output: { skipped: CronSkippedRequest[] };
  };
  "cron.reconcileRunSlot": {
    input: {
      storeKey: string;
      jobId: string;
      receiptId: string;
      parkProvider?: string;
      parkForReplacement?: boolean;
      expectedRevision?: string;
    };
    output: { job?: CronStoredJob; runSlot: boolean; stale?: true };
  };
};
