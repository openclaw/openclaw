import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronListParams } from "../../../../packages/gateway-protocol/src/schema/cron.types.ts";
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

type InventoryRow = Pick<CronCompactJob, "id" | "enabled" | "updatedAtMs">;

function updateRuntime<Row extends InventoryRow>(
  page: CronJobsListResult<Row>,
  event: Runtime,
  apply: (previous: Row, event: Runtime) => Row,
) {
  const index = page.jobs.findIndex((job) => job.id === event.jobId);
  const previous = page.jobs[index];
  if (!previous || previous.updatedAtMs > event.job.updatedAtMs) {
    return page;
  }
  return {
    ...page,
    snapshotRevision: `runtime:${event.revision}`,
    jobs: page.jobs.with(index, apply(previous, event)),
  };
}

export type ReadOptions = {
  refresh?: boolean;
  signal?: AbortSignal;
  canRead?: () => boolean;
};
export function readFullCronInventory(
  client: GatewayBrowserClient,
  params: Omit<CronListParams, "compact">,
  options: ReadOptions = {},
) {
  const owner = getCronInventory(client);
  return readRows(
    client,
    owner,
    owner.full,
    inventoryQuery({ ...params, compact: false }),
    applyFullCronRuntime,
    options,
  );
}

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
    applyCompactCronRuntime,
    options,
  );
}

function readRows<Row extends InventoryRow>(
  client: GatewayBrowserClient,
  owner: Inventory,
  entries: Map<string, Entry<Row>>,
  params: CronListParams,
  apply: (previous: Row, event: Runtime) => Row,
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
          this.value = updateRuntime(this.value, runtime, apply);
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
              result = updateRuntime(result, runtime, apply);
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

export function cachedCronInventory(
  client: GatewayBrowserClient,
  params: CronListParams & { compact: true },
): CronJobsListResult<CronCompactJob> | undefined;
export function cachedCronInventory(
  client: GatewayBrowserClient,
  params: CronListParams,
): CronJobsListResult | CronJobsListResult<CronCompactJob> | undefined;
export function cachedCronInventory(client: GatewayBrowserClient, params: CronListParams) {
  const owner = getCronInventory(client);
  const key = queryKey(inventoryQuery(params));
  return params.compact ? owner.compact.get(key)?.value : owner.full.get(key)?.value;
}
