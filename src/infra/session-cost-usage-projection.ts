import { createTimeZoneDayKeyFormatter } from "./format-time/format-datetime.js";
import type {
  SessionCostUsageDeferredMetadata,
  SessionCostUsageRollupRow,
} from "./session-cost-usage-cache.kernel.js";
import {
  canUseUsageCostRollupForPartial,
  decodeUsageCostRollup,
  decodeUsageCostRollupEnvelope,
  isUsageCostRollupFresh,
  type UsageCostRollupEntry,
} from "./session-cost-usage-rollup-codec.js";
import {
  addRollupToCostUsageSummary,
  buildSessionCostSummaryFromRollup,
  type SessionUsageRollupData,
} from "./session-cost-usage-rollup.js";
import { createEmptyCostUsageTotals as emptyTotals } from "./session-cost-usage-totals.js";
import type {
  CostUsageSummary,
  CostUsageTotals,
  SessionCostSummary,
  UsageCacheStatus,
  UsageDailyBucket,
  UsageCostTranscriptFile,
} from "./session-cost-usage.types.js";

const formatUtcDayKey = (date: Date): string =>
  `${String(date.getUTCFullYear()).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;

type UsageDayKeyFormatter = (date: Date) => string;

export type UsageCostRollupRowSource = {
  readRow: (filePath: string) => SessionCostUsageRollupRow | undefined;
  readBody: (row: SessionCostUsageRollupRow) => Uint8Array | null | Promise<Uint8Array | null>;
  onInvalidBody: (key: string) => void;
  readEntry?: (row: SessionCostUsageRollupRow) => Promise<UsageCostRollupEntry | null | undefined>;
  readDirectEntry?: (filePath: string) => UsageCostRollupEntry | undefined;
  remainingRows: Iterable<SessionCostUsageRollupRow>;
  deferredPaths?: ReadonlySet<string>;
  deferredMetadata?: ReadonlyMap<string, SessionCostUsageDeferredMetadata>;
};

export const createUsageDayKeyFormatter = (dayBucket?: UsageDailyBucket): UsageDayKeyFormatter => {
  if (dayBucket?.mode === "utc-offset") {
    return (date) =>
      formatUtcDayKey(new Date(date.getTime() + dayBucket.utcOffsetMinutes * 60 * 1000));
  }
  const timeZone =
    dayBucket?.mode === "time-zone"
      ? dayBucket.timeZone
      : Intl.DateTimeFormat().resolvedOptions().timeZone;
  return createTimeZoneDayKeyFormatter(timeZone);
};

const MAX_ZERO_FILL_DAYS = 366;

const parseDayKeyToUtcMs = (dayKey: string): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const dayMs = Date.UTC(year, monthIdx, day);
  const date = new Date(dayMs);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === monthIdx &&
    date.getUTCDate() === day
    ? dayMs
    : null;
};

const fillMissingDays = (
  dailyMap: Map<string, CostUsageTotals>,
  startMs: number,
  endMs: number,
  formatDayKey: UsageDayKeyFormatter,
): void => {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return;
  }
  const dayMs = 24 * 60 * 60 * 1000;
  const startKey = formatDayKey(new Date(startMs));
  const endKey = formatDayKey(new Date(endMs));
  const startDayMs = parseDayKeyToUtcMs(startKey);
  const endDayMs = parseDayKeyToUtcMs(endKey);
  if (startDayMs === null || endDayMs === null) {
    if (!dailyMap.has(startKey)) {
      dailyMap.set(startKey, emptyTotals());
    }
    if (!dailyMap.has(endKey)) {
      dailyMap.set(endKey, emptyTotals());
    }
    return;
  }
  const spanDays = Math.floor((endDayMs - startDayMs) / dayMs) + 1;
  if (spanDays > MAX_ZERO_FILL_DAYS) {
    return;
  }
  for (let cursorMs = startDayMs; cursorMs <= endDayMs; cursorMs += dayMs) {
    const key = formatUtcDayKey(new Date(cursorMs));
    if (!dailyMap.has(key)) {
      dailyMap.set(key, emptyTotals());
    }
  }
  if (!dailyMap.has(endKey)) {
    dailyMap.set(endKey, emptyTotals());
  }
};

const countCalendarDays = (
  startMs: number,
  endMs: number,
  formatDayKey: UsageDayKeyFormatter,
): number => {
  const startDayMs = parseDayKeyToUtcMs(formatDayKey(new Date(startMs)));
  const endDayMs = parseDayKeyToUtcMs(formatDayKey(new Date(endMs)));
  if (startDayMs === null || endDayMs === null || endDayMs < startDayMs) {
    return Math.ceil((endMs - startMs) / (24 * 60 * 60 * 1000)) + 1;
  }
  return Math.floor((endDayMs - startDayMs) / (24 * 60 * 60 * 1000)) + 1;
};

function createRollupProjectionReader(
  params: UsageCostRollupRowSource & { pricingFingerprint: string },
) {
  let latestScan = 0;
  const readEnvelope = (row: SessionCostUsageRollupRow | undefined) => {
    const envelope = row
      ? decodeUsageCostRollupEnvelope(row.valueJson, params.pricingFingerprint)
      : undefined;
    if (envelope) {
      latestScan = Math.max(latestScan, envelope.scannedAt);
    }
    return envelope;
  };
  return {
    async read<Request extends { file: UsageCostTranscriptFile }>(
      filePath: string,
      requests: readonly Request[],
      freshnessFile?: UsageCostTranscriptFile,
    ) {
      const direct = params.readDirectEntry?.(filePath);
      if (direct) {
        const row = params.readRow(filePath);
        latestScan = Math.max(latestScan, direct.scannedAt);
        const fresh = freshnessFile
          ? isUsageCostRollupFresh({ checkpoint: direct.checkpoint, file: freshnessFile })
          : undefined;
        const usable = requests.filter(({ file }) =>
          canUseUsageCostRollupForPartial({ checkpoint: direct.checkpoint, file }),
        );
        const entry =
          usable.length > 0
            ? row && params.readEntry
              ? await params.readEntry(row)
              : direct
            : undefined;
        return {
          fresh,
          checkpoint: direct.checkpoint,
          entry,
          requests: usable,
          invalidBody: false,
        };
      }
      const row = params.readRow(filePath);
      const envelope = readEnvelope(row);
      const metadata = envelope ?? params.deferredMetadata?.get(filePath);
      if (metadata) {
        latestScan = Math.max(latestScan, metadata.scannedAt);
      }
      const fresh = freshnessFile
        ? isUsageCostRollupFresh({ checkpoint: metadata?.checkpoint, file: freshnessFile })
        : undefined;
      const usable = envelope
        ? requests.filter(({ file }) =>
            canUseUsageCostRollupForPartial({ checkpoint: envelope.checkpoint, file }),
          )
        : [];
      const entry =
        row?.bodyBytes !== undefined && envelope?.body.storedBytes !== row.bodyBytes
          ? undefined
          : params.deferredPaths?.has(filePath)
            ? null
            : row && usable.length > 0
              ? params.readEntry
                ? await params.readEntry(row)
                : decodeUsageCostRollup(
                    row.valueJson,
                    params.pricingFingerprint,
                    await params.readBody(row),
                  )
              : undefined;
      const invalidBody = Boolean(row && usable.length > 0 && entry === undefined);
      if (invalidBody && row) {
        params.onInvalidBody(row.key);
      }
      return { fresh, checkpoint: metadata?.checkpoint, entry, requests: usable, invalidBody };
    },
    refreshedAt() {
      for (const row of params.remainingRows) {
        readEnvelope(row);
      }
      return latestScan || undefined;
    },
  };
}

export async function projectCostUsageSummary(
  params: UsageCostRollupRowSource & {
    files: readonly UsageCostTranscriptFile[];
    pricingFingerprint: string;
    startMs: number;
    endMs: number;
    dayBucket?: UsageDailyBucket;
  },
): Promise<CostUsageSummary> {
  const daily = new Map<string, CostUsageTotals>();
  const totals = emptyTotals();
  const formatDay = createUsageDayKeyFormatter(params.dayBucket);
  let cachedFiles = 0;
  let staleFiles = 0;
  let deferredFiles = 0;
  const reader = createRollupProjectionReader(params);
  for (const file of params.files) {
    const { fresh, entry, invalidBody } = await reader.read(file.filePath, [{ file }], file);
    if (entry === null && fresh) {
      deferredFiles += 1;
    } else if (!fresh || invalidBody || !entry) {
      staleFiles += 1;
    }
    if (!entry) {
      continue;
    }
    cachedFiles += 1;
    addRollupToCostUsageSummary({
      rollup: entry.rollup,
      civilDays: params.dayBucket?.civilDays,
      startMs: params.startMs,
      endMs: params.endMs,
      formatDay,
      daily,
      totals,
    });
  }
  return finishUsageCostSummary({
    daily,
    totals,
    startMs: params.startMs,
    endMs: params.endMs,
    formatDay,
    cacheStatus: {
      status:
        staleFiles === 0 && deferredFiles === 0
          ? "fresh"
          : cachedFiles > 0 || deferredFiles > 0
            ? "partial"
            : "stale",
      cachedFiles,
      pendingFiles: staleFiles + deferredFiles,
      staleFiles,
      refreshedAt: reader.refreshedAt(),
    },
  });
}

export function finishUsageCostSummary(params: {
  daily: Map<string, CostUsageTotals>;
  totals: CostUsageTotals;
  startMs: number;
  endMs: number;
  formatDay: UsageDayKeyFormatter;
  cacheStatus: UsageCacheStatus;
}): CostUsageSummary {
  const { daily, formatDay } = params;
  fillMissingDays(daily, params.startMs, params.endMs, formatDay);
  return {
    updatedAt: Date.now(),
    days: countCalendarDays(params.startMs, params.endMs, formatDay),
    daily: Array.from(daily, ([date, bucket]) => Object.assign({ date }, bucket)).toSorted((a, b) =>
      a.date.localeCompare(b.date),
    ),
    totals: params.totals,
    cacheStatus: params.cacheStatus,
  };
}

export async function projectSessionCostSummaries(
  params: UsageCostRollupRowSource & {
    sessions: ReadonlyArray<{ sessionId?: string; sessionFile: string }>;
    files: ReadonlyArray<UsageCostTranscriptFile | undefined>;
    applied?: Array<
      { rollup: SessionUsageRollupData; computedAt: number; staleSince?: number } | undefined
    >;
    sqliteMutationTimes?: ReadonlyMap<string, number>;
    pricingFingerprint: string;
    startMs?: number;
    endMs?: number;
    includeUntimestamped?: boolean;
    dayBucket?: UsageDailyBucket;
  },
): Promise<{
  summaries: Array<SessionCostSummary | null>;
  cacheStatus: UsageCacheStatus;
  staleSessionFiles: string[];
}> {
  const summaries = Array<SessionCostSummary | null>(params.sessions.length).fill(null);
  const requestsByPath = new Map<
    string,
    Array<{
      index: number;
      session: (typeof params.sessions)[number];
      file: UsageCostTranscriptFile;
    }>
  >();
  for (const [index, session] of params.sessions.entries()) {
    const file = params.files[index];
    if (!file) {
      continue;
    }
    const requests = requestsByPath.get(file.filePath) ?? [];
    requests.push({ index, session, file });
    requestsByPath.set(file.filePath, requests);
  }
  const startMs = params.startMs ?? Number.NEGATIVE_INFINITY;
  const endMs = params.endMs ?? Number.POSITIVE_INFINITY;
  const includeUntimestamped =
    params.includeUntimestamped === true ||
    (params.startMs === undefined && params.endMs === undefined);
  const formatDay = createUsageDayKeyFormatter(params.dayBucket);
  let cachedFiles = 0;
  let appliedAt = 0;
  for (const [index, entry] of params.applied?.entries() ?? []) {
    if (!entry) {
      continue;
    }
    summaries[index] = {
      ...buildSessionCostSummaryFromRollup({
        ...params.sessions[index]!,
        rollup: entry.rollup,
        startMs,
        endMs,
        includeUntimestamped,
        formatDay,
        civilDays: params.dayBucket?.civilDays,
      }),
      computedAt: entry.computedAt,
      ...(entry.staleSince !== undefined
        ? { staleSince: entry.staleSince, refreshing: false }
        : {}),
    };
    appliedAt = Math.max(appliedAt, entry.computedAt);
    cachedFiles++;
  }
  const deferredIndexes = new Set<number>();
  const reader = createRollupProjectionReader(params);
  const isFresh = (
    checkpoint: Parameters<typeof isUsageCostRollupFresh>[0]["checkpoint"],
    file: UsageCostTranscriptFile,
  ) =>
    isUsageCostRollupFresh({ checkpoint, file }) &&
    (params.sqliteMutationTimes?.get(file.filePath) ?? file.mtimeMs) <= file.mtimeMs;
  for (const [filePath, requests] of requestsByPath) {
    const { entry, checkpoint, requests: usableRequests } = await reader.read(filePath, requests);
    if (entry === null) {
      for (const { index, file } of requests) {
        if (isFresh(checkpoint, file)) {
          deferredIndexes.add(index);
        }
      }
    }
    if (!entry) {
      continue;
    }
    for (const { index, session, file } of usableRequests) {
      cachedFiles += 1;
      const fresh = isFresh(entry.checkpoint, file);
      summaries[index] = {
        ...buildSessionCostSummaryFromRollup({
          rollup: entry.rollup,
          civilDays: params.dayBucket?.civilDays,
          sessionId: session.sessionId,
          sessionFile: session.sessionFile,
          startMs,
          endMs,
          includeUntimestamped,
          formatDay,
        }),
        computedAt: entry.scannedAt,
        ...(!fresh
          ? {
              refreshing: false,
              staleSince: params.sqliteMutationTimes?.get(file.filePath) ?? file.mtimeMs,
            }
          : {}),
      };
    }
  }
  const staleSessionFiles = new Set<string>();
  for (const [index, session] of params.sessions.entries()) {
    if (
      !deferredIndexes.has(index) &&
      (summaries[index] === null || summaries[index]?.staleSince !== undefined)
    ) {
      staleSessionFiles.add(params.files[index]?.sourcePath ?? session.sessionFile);
    }
  }
  return {
    summaries,
    cacheStatus: {
      status:
        staleSessionFiles.size === 0 && deferredIndexes.size === 0
          ? "fresh"
          : cachedFiles > 0 || deferredIndexes.size > 0
            ? "partial"
            : "stale",
      cachedFiles,
      pendingFiles: staleSessionFiles.size + deferredIndexes.size,
      staleFiles: staleSessionFiles.size,
      refreshedAt: Math.max(appliedAt, reader.refreshedAt() ?? 0) || undefined,
    },
    staleSessionFiles: [...staleSessionFiles],
  };
}
