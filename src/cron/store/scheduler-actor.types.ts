import type { CronConfig } from "../../config/types.cron.js";
import type { PluginCommandScheduleHost } from "../plugin-command-schedule.types.js";
import type { CronNotificationIntent } from "../service/notification-intents.js";
import type { CronJob } from "../types.js";
import type {
  CronProviderBackoffSnapshot,
  CronRunQueueOperations,
  CronRunRequestContext,
} from "./run-queue.types.js";
import type { CronRunRecoveryOutcome } from "./run-recovery.types.js";

export type CronScheduleMaintenanceOptions = {
  activeHoursUserTimezone?: string | null;
  previousActiveHoursUserTimezone?: string | null;
  recomputeExpired?: boolean;
  nowMs?: number;
  repairFutureCronNextRunAtMs?: boolean;
  preserveDisabledJobId?: string;
  skipScheduleErrorHandling?: boolean;
};

export type CronSchedulerConfig = {
  cronEnabled: boolean;
  preparingAgentIds?: string[];
  busyConversationJobIds?: string[];
  deliveringReceiptIds?: string[];
  memoryAllowsExtraRun?: boolean;
  providerBackoff?: CronProviderBackoffSnapshot;
  cronConfig?: CronConfig;
  userTimezone?: string;
  defaultAgentId?: string;
  configuredChannels?: string[];
  maxMissedJobsPerRestart?: number;
  missedJobStaggerMs?: number;
  startupDeferredMissedAgentJobDelayMs?: number;
  hostProcessId?: string;
  pluginCommandHosts?: PluginCommandScheduleHost[];
};

export type CronSchedulerSnapshot = { config: CronSchedulerConfig };

export type CronSchedulerResult = CronRunQueueOperations["cron.requestRuns"]["output"] &
  CronRunQueueOperations["cron.drainQueue"]["output"] & {
    jobs: CronJob[];
    ownerless: CronJob[];
    notifications: CronNotificationIntent[];
    logs: CronRunRecoveryOutcome["logs"];
    nextWakeAtMs?: number;
    canReleaseLease?: true;
  };

type CronSchedulerCommand = {
  storeKey: string;
  channelName?: string;
  paused?: boolean;
  nowMs?: number;
  monotonicMs?: number;
  requests?: CronRunRequestContext[];
  snapshot?: CronSchedulerSnapshot;
};

export type CronSchedulerOperations = {
  "cron.schedulerStart": {
    input: CronSchedulerCommand & {
      channelName: string;
      snapshot: CronSchedulerSnapshot;
      skipJobIds?: string[];
      deferAgentWork?: boolean;
      liveSinceMs?: number;
    };
    output: CronSchedulerResult;
  };
  "cron.schedulerTick": { input: CronSchedulerCommand; output: CronSchedulerResult };
  "cron.schedulerRefresh": {
    input: CronSchedulerCommand & {
      options?: CronScheduleMaintenanceOptions;
      subscribe?: boolean;
    };
    output: CronSchedulerResult;
  };
  "cron.schedulerStop": {
    input: { storeKey: string; channelName: string };
    output: void;
  };
};

export type CronSchedulerWake = { type: "cron.schedulerWake"; storeKey: string };
