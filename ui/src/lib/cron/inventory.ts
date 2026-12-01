import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronListParams } from "../../../../packages/gateway-protocol/src/schema/cron.types.ts";
import { sortCronJobs } from "../../../../src/cron/service/list-page-sort.ts";
import {
  readCanonicalCronListPage,
  resolveCronListPageNextOffset,
} from "../../../../src/cron/service/list-page-validation.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronCompactJob, CronJobsListResult } from "../../api/types.ts";
import { subscribeToSharedRequest } from "../shared-request-subscription.ts";
import {
  getCronInventory,
  isCurrentCronInventory,
  type Entry,
  type Inventory,
  type Runtime,
} from "./inventory-connection.ts";
import { applyFullCronRuntime, applyCompactCronRuntime } from "./runtime-projection.ts";

function updateFull(page: CronJobsListResult, event: Runtime) {
  const index = page.jobs.findIndex((job) => job.id === event.jobId);
  const previous = page.jobs[index];
  if (!previous || previous.updatedAtMs > event.job.updatedAtMs) {
    return page;
  }
  return {
    ...page,
    snapshotRevision: `runtime:${event.revision}`,
    jobs: page.jobs.with(index, applyFullCronRuntime(previous, event)),
  };
}

function updateCompact(page: CronJobsListResult<CronCompactJob>, event: Runtime) {
  const index = page.jobs.findIndex((job) => job.id === event.jobId);
  const previous = page.jobs[index];
  if (!previous || previous.updatedAtMs > event.job.updatedAtMs) {
    return page;
  }
  return {
    ...page,
    snapshotRevision: `runtime:${event.revision}`,
    jobs: page.jobs.with(index, applyCompactCronRuntime(previous, event)),
  };
}

type ReadOptions = {
  refresh?: boolean;
  signal?: AbortSignal;
  canRead?: () => boolean;
};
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
  const owner = getCronInventory(client);
  return readRows(client, owner, owner.full, inventoryQuery(params), updateFull, options).then(
    (page) =>
      selectPage(
        page,
        params,
        (job) => job.state.lastRunStatus ?? job.state.lastStatus,
        (jobs) => sortCronJobs(jobs, params.sortBy ?? "nextRunAtMs", params.sortDir ?? "asc"),
      ),
  );
}

/** All scoped jobs, without the table's runtime filters, ordering or paging. */
export function readCompactCronInventory(
  client: GatewayBrowserClient,
  params: Pick<
    CronListParams,
    "agentId" | "sessionKey" | "sessionAgentId" | "query" | "scheduleKind" | "trigger"
  >,
  options: ReadOptions = {},
) {
  const owner = getCronInventory(client);
  return readRows(
    client,
    owner,
    owner.compact,
    inventoryQuery({ ...params, compact: true }),
    updateCompact,
    options,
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

function readRows<Row>(
  client: GatewayBrowserClient,
  owner: Inventory,
  entries: Map<string, Entry<Row>>,
  params: CronListParams,
  update: (page: CronJobsListResult<Row>, event: Runtime) => CronJobsListResult<Row>,
  options: ReadOptions,
): Promise<CronJobsListResult<Row>> {
  options.signal?.throwIfAborted();
  const key = queryKey(params);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      version: -1,
      applyRuntime(runtime) {
        if (this.value) {
          this.value = update(this.value, runtime);
        }
      },
    };
    entries.set(key, entry);
    if (entries.size > 128) {
      entries.delete(entries.keys().next().value!);
    }
  }
  const current = entry;
  const subscriber = {
    canRead: options.canRead ?? (() => globalThis.document?.visibilityState !== "hidden"),
  };
  if (!options.refresh && current.version === owner.version && current.value) {
    return Promise.resolve(current.value);
  }
  if (current.pending && !current.pending.controller.signal.aborted) {
    return subscribeToSharedRequest(current.pending, subscriber, options.signal);
  }
  {
    const { promise, resolve, reject } = Promise.withResolvers<CronJobsListResult<Row>>();
    const pending = {
      controller: new AbortController(),
      subscribers: new Set([subscriber]),
      promise,
    };
    current.pending = pending;
    const assertPresented = () => {
      pending.controller.signal.throwIfAborted();
      if (
        !isCurrentCronInventory(client, owner) ||
        ![...pending.subscribers].some((reader) => reader.canRead())
      ) {
        throw new DOMException("Cron inventory is no longer presented", "AbortError");
      }
    };
    void (async () => {
      try {
        for (;;) {
          if (owner.debounce) {
            await owner.debounce.promise;
          }
          assertPresented();
          const version = owner.version;
          const runtimeRevision = owner.runtimeRevision;
          const response = await client.request<CronJobsListResult<Row>>("cron.list", params, {
            signal: pending.controller.signal,
          });
          // An invalidated response cannot establish current membership, even when malformed.
          if (version !== owner.version) {
            continue;
          }
          const first = readCanonicalCronListPage<Row>(response, params.limit ?? 50);
          const jobs: Row[] = [];
          let page = first;
          let offset = 0;
          for (;;) {
            const nextOffset = resolveCronListPageNextOffset(page, offset);
            for (const job of page.jobs) {
              // A partial or malformed response must not replace the last valid scoped inventory.
              if (
                !isRecord(job) ||
                typeof job.id !== "string" ||
                !job.id ||
                typeof job.enabled !== "boolean"
              ) {
                throw new Error("cron.list returned an invalid inventory job");
              }
              jobs.push(job);
            }
            if (nextOffset === null || version !== owner.version) {
              break;
            }
            assertPresented();
            offset = nextOffset;
            const next = await client.request(
              "cron.list",
              { ...params, offset },
              { signal: pending.controller.signal },
            );
            if (version !== owner.version) {
              break;
            }
            page = readCanonicalCronListPage<Row>(next, params.limit ?? 50);
            // Name order and membership hold until the definition invalidation.
            if (first.total !== page.total) {
              throw new Error("Automation inventory changed. Refresh and try again.");
            }
          }
          pending.controller.signal.throwIfAborted();
          if (!isCurrentCronInventory(client, owner)) {
            throw new DOMException("Cron connection changed", "AbortError");
          }
          if (version !== owner.version) {
            continue;
          }
          let result: CronJobsListResult<Row> = {
            ...first,
            jobs,
            limit: jobs.length,
            hasMore: false,
            nextOffset: null,
          };
          for (const runtime of owner.runtime.values()) {
            if (runtime.revision > runtimeRevision) {
              result = update(result, runtime);
            }
          }
          current.value = result;
          current.version = version;
          return result;
        }
      } catch (error) {
        if (current.pending === pending) {
          current.version = -1;
          current.value = undefined;
        }
        throw error;
      } finally {
        if (current.pending === pending) {
          current.pending = undefined;
        }
      }
    })().then(resolve, reject);
    return subscribeToSharedRequest(pending, subscriber, options.signal);
  }
}

function inventoryQuery(params: CronListParams) {
  return {
    ...params,
    compact: params.compact === true,
    enabled: "all" as const,
    includeDisabled: true,
    includeDeliveryPreviews: params.compact ? false : (params.includeDeliveryPreviews ?? true),
    query: params.query?.trim() || undefined,
    scheduleKind: params.scheduleKind ?? "all",
    trigger: params.trigger ?? "all",
    sortBy: "name" as const,
    sortDir: "asc" as const,
    lastRunStatus: "all" as const,
    limit: 200,
    offset: 0,
  };
}

function queryKey(params: CronListParams) {
  return JSON.stringify(
    Object.keys(params)
      .toSorted()
      .filter((key) => Reflect.get(params, key) !== undefined)
      .map((key) => [key, Reflect.get(params, key)]),
  );
}

/** A row click carries selection intent, not an editor or a second copy of the inventory. */
export function selectListedCronJob(
  client: GatewayBrowserClient,
  scopeId: string | null,
  jobId: string,
) {
  getCronInventory(client).selected = { jobId, scopeId };
}

export function readSelectedCronPreview(
  client: GatewayBrowserClient,
  scopeId: string | null,
  jobId: string,
) {
  const owner = getCronInventory(client);
  if (owner.selected?.jobId !== jobId || owner.selected.scopeId !== scopeId) {
    return undefined;
  }
  const compact = owner.compact.get(queryKey(inventoryQuery({ compact: true })));
  const row =
    compact?.version === owner.version && compact.value?.jobs.find((job) => job.id === jobId);
  if (!row) {
    return undefined;
  }
  // The page and sidebar can finish in either order. Only a matching full definition
  // can supply the description and saved prompt missing from the compact row.
  const full = owner.full.get(
    queryKey(inventoryQuery({ agentId: scopeId ?? undefined, includeDeliveryPreviews: false })),
  );
  const job =
    full?.version === owner.version &&
    full.value?.jobs.find((entry) => entry.id === jobId && entry.updatedAtMs === row.updatedAtMs);
  return job || row;
}

/** Runtime cannot introduce membership; the canonical scope includes every runtime-filter candidate. */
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
  const owner = getCronInventory(client);
  const source = inventoryQuery(params);
  const key = queryKey(source);
  const page = params.compact ? owner?.compact.get(key)?.value : owner?.full.get(key)?.value;
  return page?.jobs.some((job) => job.id === payload.jobId) === true;
}
