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
  /** Recheck user-zone windows on config publication; null selects the host fallback. */
  activeHoursUserTimezone?: string | null;
  previousActiveHoursUserTimezone?: string | null;
  recomputeExpired?: boolean;
  nowMs?: number;
  repairFutureCronNextRunAtMs?: boolean;
  /** Manual force runs retain the disabled job's pending schedule. */
  preserveDisabledJobId?: string;
  skipScheduleErrorHandling?: boolean;
};

export type CronSchedulerConfig = {
  cronEnabled: boolean;
  preparingAgentIds?: string[];
  /** See `cron.drainQueue`. */
  busyConversationJobIds?: string[];
  deliveringReceiptIds?: string[];
  /** See `cron.drainQueue`. */
  memoryAllowsExtraRun?: boolean;
  /** See `cron.drainQueue`. */
  providerBackoff?: CronProviderBackoffSnapshot;
  cronConfig?: CronConfig;
  userTimezone?: string;
  defaultAgentId?: string;
  configuredChannels?: string[];
  maxMissedJobsPerRestart?: number;
  missedJobStaggerMs?: number;
  startupDeferredMissedAgentJobDelayMs?: number;
  /** The Gateway process that owns this scheduler; see `cron.drainQueue`. */
  hostProcessId?: string;
  /** Plugin instances that can serve command schedules; see `cron.drainQueue`. */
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
      /** Slots due at or after this process went live are late, not downtime catch-up. */
      liveSinceMs?: number;
    };
    output: CronSchedulerResult;
  };
  "cron.schedulerTick": { input: CronSchedulerCommand; output: CronSchedulerResult };
  "cron.schedulerRefresh": {
    input: CronSchedulerCommand & {
      options?: CronScheduleMaintenanceOptions;
    };
    output: CronSchedulerResult;
  };
  "cron.schedulerStop": {
    input: { storeKey: string; channelName: string };
    output: void;
  };
};

export type CronSchedulerWake = { type: "cron.schedulerWake"; storeKey: string };
