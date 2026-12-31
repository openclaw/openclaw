import type { CronCreatorChannelCheck } from "../tools-allow.js";
import type { CronJob, CronRunStatus } from "../types.js";

export type CronJobsSortBy = "nextRunAtMs" | "updatedAtMs" | "name";

export type CronSortDir = "asc" | "desc";

export type CronListPageOptions = {
  includeDisabled?: boolean;
  limit?: number;
  offset?: number;
  query?: string;
  enabled?: "all" | "enabled" | "disabled";
  scheduleKind?: "all" | "at" | "every" | "cron" | "on-exit" | "stream" | "event";
  lastRunStatus?: "all" | CronRunStatus | "unknown";
  trigger?: "all" | "conditional" | "unconditional";
  sortBy?: CronJobsSortBy;
  sortDir?: CronSortDir;
  agentId?: string;
};

export type CronListPageResult<TJobs extends readonly CronJob[] = CronJob[]> = {
  jobs: TJobs;
  /** Internal facts for projecting this page. Never include these in the wire response. */
  confirmedChannels?: ReadonlyMap<string, CronCreatorChannelCheck>;
  selectedJobIds?: Set<string>;
  snapshotRevision: string;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
};
