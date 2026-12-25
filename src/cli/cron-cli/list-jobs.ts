import { randomUUID } from "node:crypto";
import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type {
  CronListPageOptions,
  CronListPageResult,
} from "../../cron/service/list-page-types.js";
import type { CronDeliveryPreview, CronJob } from "../../cron/types.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import type { GatewayRpcOpts } from "../gateway-rpc.js";
import { callGatewayFromCli } from "../gateway-rpc.js";
import { createCronAmbiguousNameError, type ListedCronJob } from "./shared.js";

const CRON_LIST_PAGE_SIZE = 200;
const CRON_LIST_MAX_PAGES = 50;
const CRON_LIST_MAX_SNAPSHOT_RESTARTS = 3;

type GatewayCronListPage = Partial<CronListPageResult<ListedCronJob[]>> & {
  deliveryPreviews?: Record<string, CronDeliveryPreview>;
};

type GatewayCronJobInventory = GatewayCronListPage & { jobs: ListedCronJob[] };

export function isUnknownCronGetMethodError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    error.name === "GatewayClientRequestError" &&
    (error as Error & { gatewayCode?: unknown }).gatewayCode === "INVALID_REQUEST" &&
    error.message.includes("unknown method: cron.get")
  );
}

export async function listCronJobsFromGateway(
  opts: GatewayRpcOpts,
  filters: Pick<CronListPageOptions, "includeDisabled" | "agentId" | "query">,
  options: { allowLegacyUnversionedPagination?: boolean } = {},
): Promise<GatewayCronJobInventory> {
  const signal = getAsyncWorkSignal();
  let allowLegacyUnversionedPagination = options.allowLegacyUnversionedPagination === true;
  for (let restart = 0; restart <= CRON_LIST_MAX_SNAPSHOT_RESTARTS; restart += 1) {
    let offset = 0;
    let snapshotRevision: string | undefined;
    let total: number | undefined;
    let pageMetadataMode: "canonical" | "legacy" | undefined;
    let firstPage: GatewayCronListPage | undefined;
    let snapshotChanged = false;
    const jobs: ListedCronJob[] = [];
    const deliveryPreviews: Record<string, CronDeliveryPreview> = {};

    for (let pageNumber = 0; pageNumber < CRON_LIST_MAX_PAGES; pageNumber += 1) {
      signal?.throwIfAborted();
      const page = (await callGatewayFromCli(
        "cron.list",
        opts,
        {
          ...filters,
          limit: CRON_LIST_PAGE_SIZE,
          offset,
        },
        { signal },
      )) as GatewayCronListPage | null;

      const hasCanonicalMetadata =
        page !== null &&
        typeof page === "object" &&
        (page.snapshotRevision !== undefined ||
          page.total !== undefined ||
          page.offset !== undefined ||
          page.limit !== undefined);
      if (
        !page ||
        typeof page !== "object" ||
        !Array.isArray(page.jobs) ||
        page.jobs.length > CRON_LIST_PAGE_SIZE ||
        (page.snapshotRevision !== undefined &&
          (typeof page.snapshotRevision !== "string" || page.snapshotRevision.length === 0)) ||
        (page.total !== undefined && asSafeIntegerInRange(page.total, { min: 0 }) === undefined) ||
        (page.offset !== undefined &&
          asSafeIntegerInRange(page.offset, { min: 0 }) === undefined) ||
        (page.limit !== undefined &&
          (asSafeIntegerInRange(page.limit, { min: 1, max: CRON_LIST_PAGE_SIZE }) === undefined ||
            page.jobs.length > page.limit)) ||
        (page.hasMore !== undefined && typeof page.hasMore !== "boolean") ||
        (hasCanonicalMetadata &&
          (page.snapshotRevision === undefined ||
            page.total === undefined ||
            page.offset === undefined ||
            page.limit === undefined ||
            page.hasMore === undefined ||
            page.nextOffset === undefined))
      ) {
        throw new Error("cron.list returned an invalid inventory page");
      }

      const currentMetadataMode = hasCanonicalMetadata ? "canonical" : "legacy";
      if (pageMetadataMode !== undefined && pageMetadataMode !== currentMetadataMode) {
        snapshotChanged = true;
        break;
      }

      if (
        (snapshotRevision !== undefined && page.snapshotRevision !== snapshotRevision) ||
        (total !== undefined && page.total !== total)
      ) {
        snapshotChanged = true;
        break;
      }

      if (page.offset !== undefined && page.offset !== offset) {
        throw new Error("cron.list returned an invalid inventory page");
      }

      if (!hasCanonicalMetadata && !allowLegacyUnversionedPagination) {
        const probeJob = page.jobs[0];
        if (probeJob && (typeof probeJob.id !== "string" || probeJob.id.length === 0)) {
          throw new Error("cron.list returned an invalid inventory page");
        }
        const probeJobId = probeJob?.id ?? randomUUID();
        try {
          await callGatewayFromCli("cron.get", opts, { id: probeJobId }, { signal });
        } catch (error) {
          if (isUnknownCronGetMethodError(error)) {
            allowLegacyUnversionedPagination = true;
          } else if (!isMissingCronGetError(error, probeJobId)) {
            throw error;
          }
        }
        if (!allowLegacyUnversionedPagination) {
          throw new Error("cron.list returned an invalid inventory page");
        }
      }

      pageMetadataMode ??= currentMetadataMode;
      firstPage ??= page;
      snapshotRevision ??= page.snapshotRevision;
      total ??= page.total;
      jobs.push(...page.jobs);
      if (page.deliveryPreviews) {
        Object.assign(deliveryPreviews, page.deliveryPreviews);
      }

      if (!page.hasMore) {
        if (
          (total !== undefined && jobs.length !== total) ||
          (page.nextOffset !== undefined && page.nextOffset !== null)
        ) {
          throw new Error("cron.list returned an inconsistent terminal inventory page");
        }
        return {
          ...firstPage,
          jobs,
          ...(Object.keys(deliveryPreviews).length > 0 ? { deliveryPreviews } : {}),
          ...(firstPage.hasMore !== undefined ? { hasMore: false, nextOffset: null } : {}),
        };
      }

      if (
        typeof page.nextOffset !== "number" ||
        !Number.isSafeInteger(page.nextOffset) ||
        page.nextOffset <= offset ||
        (total !== undefined && page.nextOffset !== offset + page.jobs.length)
      ) {
        throw new Error("cron.list pagination did not advance while looking up automation");
      }
      offset = page.nextOffset;
    }

    if (!snapshotChanged) {
      throw new Error("cron.list pagination exceeded maximum pages while looking up automation");
    }
  }

  throw new Error("cron.list inventory changed repeatedly while reading automations");
}

function isMissingCronGetError(error: unknown, id: string): error is Error {
  return (
    isUnknownCronGetMethodError(error) ||
    (error instanceof Error &&
      error.name === "GatewayClientRequestError" &&
      (error as Error & { gatewayCode?: unknown }).gatewayCode === "INVALID_REQUEST" &&
      (error.message.includes(`automation not found: ${id}`) ||
        error.message.includes(`cron job not found: ${id}`)))
  );
}

export async function findCronJobByIdOrName(
  opts: GatewayRpcOpts,
  idOrName: string,
  options: { includeDeliveryPreview?: boolean } = {},
): Promise<{ job?: ListedCronJob; deliveryPreview?: CronDeliveryPreview }> {
  const signal = getAsyncWorkSignal();
  let allowLegacyUnversionedPagination = false;
  try {
    signal?.throwIfAborted();
    const directJob = (await callGatewayFromCli("cron.get", opts, { id: idOrName }, { signal })) as
      | CronJob
      | undefined;
    if (directJob?.id === idOrName) {
      if (!options.includeDeliveryPreview) {
        return { job: directJob };
      }
      const inventory = await listCronJobsFromGateway(opts, {
        includeDisabled: true,
        query: idOrName,
      });
      const listed = inventory.jobs.find(
        (candidate) =>
          candidate.id === directJob.id && candidate.updatedAtMs === directJob.updatedAtMs,
      );
      return {
        job: { ...directJob, effectiveAgentId: listed?.effectiveAgentId },
        deliveryPreview: inventory.deliveryPreviews?.[directJob.id],
      };
    }
  } catch (error) {
    if (!isMissingCronGetError(error, idOrName)) {
      throw error;
    }
    allowLegacyUnversionedPagination = isUnknownCronGetMethodError(error);
  }

  const inventory = await listCronJobsFromGateway(
    opts,
    { includeDisabled: true },
    { allowLegacyUnversionedPagination },
  );
  const needle = normalizeLowercaseStringOrEmpty(idOrName);
  let job = inventory.jobs.find(
    (candidate) => normalizeLowercaseStringOrEmpty(candidate.id) === needle,
  );
  if (!job) {
    const matches = inventory.jobs.filter(
      (candidate) =>
        normalizeLowercaseStringOrEmpty(candidate.name) === needle ||
        normalizeLowercaseStringOrEmpty(candidate.displayName) === needle,
    );
    if (matches.length > 1) {
      throw createCronAmbiguousNameError(matches);
    }
    job = matches[0];
  }
  return { job, deliveryPreview: job ? inventory.deliveryPreviews?.[job.id] : undefined };
}
