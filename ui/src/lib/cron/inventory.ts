import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronListParams } from "../../../../packages/gateway-protocol/src/schema/cron.types.ts";
import { sortCronJobs } from "../../../../src/cron/service/list-page-sort.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronCompactJob, CronJobsListResult } from "../../api/types.ts";
import {
  cachedCronInventory,
  readCompactCronInventory,
  readFullCronInventory,
  type ReadOptions,
} from "./inventory-source.ts";

type CompactParams = CronListParams & { compact: true };
type FullParams = CronListParams & { compact?: false };

export function readCronInventory(
  client: GatewayBrowserClient,
  params: CompactParams,
  options?: ReadOptions,
): Promise<CronJobsListResult<CronCompactJob>>;
export function readCronInventory(
  client: GatewayBrowserClient,
  params: FullParams,
  options?: ReadOptions,
): Promise<CronJobsListResult>;
export function readCronInventory(
  client: GatewayBrowserClient,
  params: CronListParams,
  options: ReadOptions = {},
) {
  if (params.compact) {
    return readCompactCronInventory(client, params, options).then((page) =>
      selectPage(
        page,
        params,
        (job) => job.lastRunStatus,
        (jobs) =>
          sortCronJobs(
            jobs.map((job) => ({
              id: job.id,
              name: job.name,
              updatedAtMs: job.updatedAtMs,
              state: { nextRunAtMs: job.nextRunAtMs ?? undefined },
              job,
            })),
            params.sortBy ?? "nextRunAtMs",
            params.sortDir ?? "asc",
          ).map(({ job }) => job),
      ),
    );
  }
  return readFullCronInventory(client, params, options).then((page) =>
    selectPage(
      page,
      params,
      (job) => job.state.lastRunStatus ?? job.state.lastStatus,
      (jobs) => sortCronJobs(jobs, params.sortBy ?? "nextRunAtMs", params.sortDir ?? "asc"),
    ),
  );
}

function selectPage<Row extends { enabled: boolean }>(
  page: CronJobsListResult<Row>,
  params: CronListParams,
  status: (row: Row) => string | null | undefined,
  sort: (rows: Row[]) => Row[],
): CronJobsListResult<Row> {
  const wanted = params.lastRunStatus;
  const enabled = params.enabled ?? (params.includeDisabled ? "all" : "enabled");
  const jobs = sort(
    page.jobs.filter(
      (job) =>
        (enabled === "all" || job.enabled === (enabled === "enabled")) &&
        (!wanted || wanted === "all" || (status(job) ?? "unknown") === wanted),
    ),
  );
  const offset = params.offset ?? 0;
  const limit = params.limit ?? 50;
  const next = Math.min(jobs.length, offset + limit);
  return {
    ...page,
    jobs: jobs.slice(offset, next),
    total: jobs.length,
    offset,
    limit,
    hasMore: next < jobs.length,
    nextOffset: next < jobs.length ? next : null,
  };
}

export function cronInventoryHasJob(
  client: GatewayBrowserClient,
  params: CronListParams,
  payload: unknown,
): boolean {
  if (
    !isRecord(payload) ||
    typeof payload.jobId !== "string" ||
    !["started", "finished", "scheduled"].includes(String(payload.action))
  ) {
    return false;
  }
  const page = cachedCronInventory(client, params);
  return page?.jobs.some((job) => job.id === payload.jobId) === true;
}
