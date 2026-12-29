import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronJobScratchState, CronJobScratchWriteResult } from "../cron/scratch-contract.js";
import type { CronServiceContract } from "../cron/service-contract.js";
import type { ScheduledWorkImpact } from "../cron/service/openclaw-id-impact.js";
import type { CronJob, CronJobPatch, CronStoredJob } from "../cron/types.js";
import type { DeferredHookWake } from "../cron/wake-contract.js";
import type { CronExitWatchers } from "./cron-exit-watchers.js";

export type GatewayCronServiceContract = CronServiceContract & {
  stopOpenClawIdRuns?: import("../cron/service.js").CronService["stopOpenClawIdRuns"];
  suspendOpenClawIdJobs?: import("../cron/service.js").CronService["suspendOpenClawIdJobs"];
  reauthorizeOpenClawIdJobs?: import("../cron/service.js").CronService["reauthorizeOpenClawIdJobs"];
  openClawIdResetImpact?: ScheduledWorkImpact;
  readCreatorChannels: import("../cron/service.js").CronService["readCreatorChannels"];
  getLoadedJobs(): readonly CronStoredJob[] | undefined;
  acceptsScriptPayload(job: CronStoredJob, script: string): boolean;
  /** Records an automation review; an offer survives only while the job keeps that definition. */
  recordReview(id: string, review: NonNullable<CronStoredJob["state"]["review"]>): Promise<void>;
  prepareStoreKey?(): Promise<string>;
  resolveLastDeliveryChannel?(job: CronStoredJob, patch: CronJobPatch): Promise<string | undefined>;
  getStoreKey?(): string;
  quiesceJobs(
    jobs: readonly { id: string; revision: string }[],
    commitGuard: (cancel: () => void) => void | Promise<void>,
  ): Promise<void>;
  removeStaleJobFamily(
    family: { declarationKey: string; name: string; ownerPluginTag: string },
    opts?: { commitGuard?: () => void },
  ): Promise<number>;
  waitForManualRun(runId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  readScratch(
    id: string,
    options?: { assertCurrent?: () => void; signal?: AbortSignal },
  ): Promise<CronJobScratchState>;
  writeScratch(
    id: string,
    params: {
      content: string | null;
      expectedRevision?: number;
      sourceSha256?: string;
      commitGuard?: () => void;
    },
  ): Promise<CronJobScratchWriteResult>;
  removeAgentJobsTransactional<T>(agentId: string, commit: () => Promise<T>): Promise<T>;
  pauseScheduling(): void;
  resumeScheduling(): void;
  getSuspensionBlockerCount?(): number;
  prepareWake?(): Promise<void>;
  stopAndDrain?(): Promise<void>;
};

export type GatewayCronState = {
  cron: GatewayCronServiceContract;
  deferHookWake?: DeferredHookWake;
  storePath: string;
  cronEnabled: boolean;
  readHeartbeatSummary?: (cfg: OpenClawConfig) => Promise<CronJob[]>;
  prepareExitWatcherHandoff?: () => Promise<GatewayCronExitWatcherHandoff | undefined>;
  reconcileExitWatchers: () => Promise<void>;
  reconcileStreamWatchers: () => Promise<void>;
  stopStreamWatchers: () => Promise<void>;
};

export type GatewayCronExitWatcherHandoff = {
  current: () => CronExitWatchers;
  adopt: (watchers: CronExitWatchers) => Promise<void> | void;
  stopOwner: () => Promise<void>;
};
