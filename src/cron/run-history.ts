import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { uniqueValues } from "@openclaw/normalization-core/string-normalization";
import { normalizeAgentId } from "../routing/session-key.js";
import { foldSearchCase } from "../shared/search-case.js";
import {
  compareCronRunRecordsNewestFirst,
  cronRunRecordStoreKey,
  cronRunRecordToRunLogEntry,
  isCronDeliveryStatus,
  isCronRunStatus,
} from "./run-history-detail.js";
import { cronRunEntryMatchesLink } from "./run-link.js";
import type { CronRunLogEntry } from "./run-log-types.js";
import type { CronRunRecord } from "./store/run-history.types.js";
import type { CronDeliveryStatus, CronRunStatus } from "./types.js";

type CronRunHistorySortDir = "asc" | "desc";
type CronRunHistoryStatusFilter = "all" | CronRunStatus;

export type ReadCronRunHistoryPageOptions = {
  storeKey: string;
  view?: "full" | "summary";
  limit?: number;
  offset?: number;
  jobId?: string;
  agentId?: string;
  runId?: string;
  status?: CronRunHistoryStatusFilter;
  statuses?: CronRunStatus[];
  deliveryStatus?: CronDeliveryStatus;
  deliveryStatuses?: CronDeliveryStatus[];
  query?: string;
  queryMatchedTaskIds?: ReadonlySet<string>;
  sortDir?: CronRunHistorySortDir;
  jobNameById?: Record<string, string>;
  entryFilter?: (entry: CronRunLogEntry) => boolean;
};

type CronRunHistoryPage = {
  entries: CronRunLogEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
};

const INVALID_CRON_RUN_JOB_ID_MESSAGE = "invalid cron run job id";

export function normalizeCronRunJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error(INVALID_CRON_RUN_JOB_ID_MESSAGE);
  }
  return trimmed;
}

export function isInvalidCronRunJobIdError(error: unknown): boolean {
  return error instanceof Error && error.message === INVALID_CRON_RUN_JOB_ID_MESSAGE;
}

function normalizeStatusFilter<T>(
  values: T[] | undefined,
  fallback: unknown,
  predicate: (value: unknown) => value is T,
): T[] | null {
  if (values?.length) {
    const validValues = values.filter(predicate);
    if (validValues.length > 0) {
      return uniqueValues(validValues);
    }
  }
  return predicate(fallback) ? [fallback] : null;
}

function resolveJobName(jobId: string, jobNameById?: Record<string, string>) {
  return jobNameById && Object.hasOwn(jobNameById, jobId) ? jobNameById[jobId] : undefined;
}

function queryText(entry: CronRunLogEntry, jobNameById?: Record<string, string>): string {
  return [
    entry.summary ?? "",
    entry.error ?? "",
    entry.deliveryError ?? "",
    entry.errorReason ?? "",
    entry.diagnostics?.summary ?? "",
    ...(entry.diagnostics?.entries ?? []).map((diagnostic) => diagnostic.message),
    entry.jobId,
    resolveJobName(entry.jobId, jobNameById) ?? "",
    entry.delivery?.intended?.channel ?? "",
    entry.delivery?.resolved?.channel ?? "",
    ...(entry.delivery?.messageToolSentTo ?? []).map((target) => target.channel),
  ].join(" ");
}

export function cronRunHistoryMatchesQuery(
  entry: CronRunLogEntry,
  query: string,
  jobNameById?: Record<string, string>,
): boolean {
  return foldSearchCase(normalizeLowercaseStringOrEmpty(queryText(entry, jobNameById)))
    .normalize("NFC")
    .includes(foldSearchCase(normalizeLowercaseStringOrEmpty(query)).normalize("NFC"));
}

function attachJobNames(entries: CronRunLogEntry[], jobNameById?: Record<string, string>): void {
  for (const entry of entries) {
    const jobName = resolveJobName(entry.jobId, jobNameById);
    if (jobName) {
      entry.jobName = jobName;
    }
  }
}

export function projectCronRunHistoryPage(
  records: readonly CronRunRecord[],
  options: ReadCronRunHistoryPageOptions,
): CronRunHistoryPage {
  return selectCronRunHistoryPage(records, options).page;
}

export type NormalizedCronRunHistoryPageOptions = {
  jobId: string | undefined;
  limit: number;
  offset: number;
  statuses: CronRunStatus[] | null;
  deliveryStatuses: CronDeliveryStatus[] | null;
  runId: string | undefined;
  agentId: string | undefined;
  query: string;
  sortDir: CronRunHistorySortDir;
  view: "full" | "summary";
};

export function normalizeCronRunHistoryPageOptions(
  options: Pick<
    ReadCronRunHistoryPageOptions,
    | "jobId"
    | "limit"
    | "offset"
    | "status"
    | "statuses"
    | "deliveryStatus"
    | "deliveryStatuses"
    | "runId"
    | "agentId"
    | "query"
    | "sortDir"
    | "view"
  >,
): NormalizedCronRunHistoryPageOptions {
  return {
    jobId: options.jobId ? normalizeCronRunJobId(options.jobId) : undefined,
    limit: Math.max(1, Math.min(200, Math.floor(options.limit ?? 50))),
    offset: Math.max(0, Math.floor(options.offset ?? 0)),
    statuses: normalizeStatusFilter(options.statuses, options.status, isCronRunStatus),
    deliveryStatuses: normalizeStatusFilter(
      options.deliveryStatuses,
      options.deliveryStatus,
      isCronDeliveryStatus,
    ),
    runId: normalizeOptionalString(options.runId),
    agentId: options.agentId ? normalizeAgentId(options.agentId) : undefined,
    query: normalizeLowercaseStringOrEmpty(options.query),
    sortDir: options.sortDir === "asc" ? "asc" : "desc",
    view: options.view === "summary" ? "summary" : "full",
  };
}

export function selectCronRunHistoryPage(
  records: readonly CronRunRecord[],
  options: ReadCronRunHistoryPageOptions,
): { page: CronRunHistoryPage; records: CronRunRecord[] } {
  const { jobId, limit, offset, statuses, deliveryStatuses, runId, agentId, query, sortDir, view } =
    normalizeCronRunHistoryPageOptions(options);
  const sortMultiplier = sortDir === "asc" ? -1 : 1;
  let rows = records
    .filter(
      (record) =>
        (!jobId || record.jobId === jobId) && cronRunRecordStoreKey(record) === options.storeKey,
    )
    .filter((record) => !agentId || record.agentId === agentId)
    .map((record) => {
      const entry = cronRunRecordToRunLogEntry(record);
      if (entry?.delivered === true && entry.deliveryStatus === undefined) {
        entry.deliveryStatus = "delivered";
      }
      return { record, entry };
    })
    .filter((row): row is { record: CronRunRecord; entry: CronRunLogEntry } => row.entry !== null);
  if (runId) {
    const exact = rows.filter(({ entry }) => entry.runId === runId);
    const aliases = exact.length
      ? []
      : rows.filter(({ entry }) => cronRunEntryMatchesLink(runId, entry));
    rows = exact.length ? exact : aliases.length === 1 ? aliases : [];
  }
  rows = rows
    .filter(({ record, entry }) => {
      if (statuses && (!entry.status || !statuses.includes(entry.status))) {
        return false;
      }
      if (deliveryStatuses && !deliveryStatuses.includes(entry.deliveryStatus ?? "not-requested")) {
        return false;
      }
      return (
        (!query ||
          (options.queryMatchedTaskIds
            ? options.queryMatchedTaskIds.has(record.id)
            : cronRunHistoryMatchesQuery(entry, query, options.jobNameById))) &&
        (!options.entryFilter || options.entryFilter(entry))
      );
    })
    .toSorted(
      (left, right) => sortMultiplier * compareCronRunRecordsNewestFirst(left.record, right.record),
    );
  const total = rows.length;
  const boundedOffset = Math.min(total, offset);
  const selected = rows.slice(boundedOffset, boundedOffset + limit);
  const entries = selected.map(({ entry }) => entry);
  attachJobNames(entries, options.jobNameById);
  if (view === "summary") {
    for (const entry of entries) {
      delete entry.diagnostics;
      delete entry.delivery;
      delete entry.failureNotificationDelivery;
    }
  }
  const nextOffset = boundedOffset + entries.length;
  return {
    records: selected.map(({ record }) => record),
    page: {
      entries,
      total,
      offset: boundedOffset,
      limit,
      hasMore: nextOffset < total,
      nextOffset: nextOffset < total ? nextOffset : null,
    },
  };
}
