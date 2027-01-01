import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import { readUsageOverviewSortValue } from "../../infra/session-cost-usage-overview-batch.js";
import {
  buildUsageOverviewReport,
  readUsageOverviewPage,
  type UsageOverviewPackedUsage,
  type UsageOverviewReportInput,
  type UsageOverviewTask,
  type UsageOverviewTaskResult,
} from "../../infra/session-cost-usage-overview-report.js";
import type { UsageDailyBucket } from "../../infra/session-cost-usage.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import {
  selectUsageModelCohorts,
  type UsageModelCohorts,
} from "../../shared/usage-model-cohorts.js";
import { usageOverviewRowKey, type UsageSearchCheck } from "../../shared/usage-overview.js";
import { extractQueryTerms } from "../../shared/usage-query.js";
import { usageOverviewPage } from "../../shared/usage-table-page.js";
import type {
  SessionUsageEntry,
  UsageOverviewOptions,
  UsageOverviewSlice,
} from "../../shared/usage-types.js";
import { withUsageRowAttribution } from "./usage-row-attribution.js";

export type UsageOverviewUsage = {
  packed: UsageOverviewPackedUsage[];
  refs: Map<string, readonly [number, number]>;
  prepared?: { members: string; cohorts: UsageModelCohorts };
};

const pool = new WorkerTaskPool<UsageOverviewTask, UsageOverviewTaskResult>({
  workerClass: "compute",
  sharedCompute: true,
  workerUrl: resolveRuntimeProcessEntrypointUrl("usageOverview"),
});

type UsageOverviewReportParams = {
  usage: UsageOverviewUsage;
  options: UsageOverviewOptions;
  dayBucket: UsageDailyBucket;
};

function usageOverviewReportInput(
  params: UsageOverviewReportParams & { rows: SessionUsageEntry[] },
): UsageOverviewReportInput {
  const rows = params.rows.map((row): UsageOverviewReportInput["rows"][number] => ({
    key: row.key,
    label: row.label,
    sessionId: row.sessionId,
    updatedAt: row.updatedAt,
    agentId: row.agentId,
    channel: row.channel,
    chatType: row.chatType,
    model: row.model,
    modelProvider: row.modelProvider,
    providerOverride: row.providerOverride,
    origin: row.origin?.provider ? { provider: row.origin.provider } : undefined,
    creatorKey: row.creatorKey,
    createdActor: row.createdActor,
    computing: row.computing,
    hasContextWeight: row.hasContextWeight,
    usage: row.usage,
    usageRef: params.usage.refs.get(usageOverviewRowKey(row)),
  }));
  return {
    packed: params.usage.packed,
    rows,
    options: params.options,
    dayBucket: params.dayBucket,
  };
}

const usageOverviewMembers = (rows: readonly SessionUsageEntry[], contextAffectsQuery = false) =>
  rows
    .map((row) =>
      contextAffectsQuery
        ? `${usageOverviewRowKey(row)}\u0000${row.hasContextWeight ? 1 : 0}`
        : usageOverviewRowKey(row),
    )
    .join("\n");

export async function prepareUsageOverviewUsage(params: {
  usage: UsageOverviewUsage;
  rows: SessionUsageEntry[];
  dayBucket: UsageDailyBucket;
}): Promise<void> {
  const input = usageOverviewReportInput({ ...params, options: {} });
  const result = await pool.run(
    { kind: "prepare", input },
    {
      signal: getAsyncWorkSignal(),
      inputBytes: usageOverviewInputBytes(params.usage, params.rows.length),
    },
  );
  if (result.kind !== "prepared") {
    throw new Error("Expected prepared Usage cohorts");
  }
  params.usage.prepared = { members: usageOverviewMembers(params.rows), cohorts: result.value };
}

function usageOverviewInputBytes(usage: UsageOverviewUsage, rows: number) {
  return usage.packed.reduce(
    (sum, { batch }) =>
      batch.values.reduce((bytes, chunk) => bytes + chunk.buffer.byteLength, sum) +
      batch.offsets.byteLength,
    rows * 512,
  );
}

export type UsageOverviewReporter = {
  run: (rows: SessionUsageEntry[]) => Promise<UsageOverviewSlice>;
  covers: (rows: readonly SessionUsageEntry[]) => boolean;
  local: (rows: SessionUsageEntry[]) => UsageOverviewSlice;
};

export function createUsageOverviewReporter(params: {
  usage: UsageOverviewUsage | undefined;
  options: UsageOverviewOptions | undefined;
  dayBucket: UsageDailyBucket;
  verifySearch: (rows: SessionUsageEntry[], checks: UsageSearchCheck[]) => Promise<void>;
  read: <T>(load: () => Promise<T>, partial: () => T) => Promise<T>;
}): UsageOverviewReporter | undefined {
  const { usage, options, dayBucket } = params;
  if (!usage || !options) {
    return undefined;
  }
  const contextAffectsQuery = extractQueryTerms(options.query ?? "").some(
    ({ key, value }) =>
      normalizeLowercaseStringOrEmpty(key) === "has" &&
      normalizeLowercaseStringOrEmpty(value) === "context",
  );
  let report: { members: string; slice: Promise<UsageOverviewSlice> } | undefined;
  return {
    run(rows) {
      const members = usageOverviewMembers(rows, contextAffectsQuery);
      if (report?.members !== members) {
        const prepared = usage.prepared;
        const selection =
          !contextAffectsQuery && prepared?.members === members
            ? selectUsageModelCohorts(prepared.cohorts, options)
            : undefined;
        let task: UsageOverviewTask;
        if (selection) {
          const { indices, ...query } = selection;
          const page = usageOverviewPage(
            indices.map((index) => rows[index]!),
            options,
            options.sort && options.sort !== "recent"
              ? (row) => {
                  const ref = usage.refs.get(usageOverviewRowKey(row));
                  return ref
                    ? readUsageOverviewSortValue(usage.packed[ref[0]]!.batch, ref[1], options.sort)
                    : undefined;
                }
              : undefined,
          );
          task = {
            kind: "cohorts",
            input: {
              ...query,
              rows: readUsageOverviewPage(
                usageOverviewReportInput({ rows: page, usage, options, dayBucket }),
              ),
            },
            options,
            dayBucket,
          };
        } else {
          task = {
            kind: "report",
            input: usageOverviewReportInput({ rows, usage, options, dayBucket }),
          };
        }
        const run = async () => {
          const result = await pool.run(task, {
            signal: getAsyncWorkSignal(),
            inputBytes: usageOverviewInputBytes(usage, rows.length),
          });
          if (result.kind !== "report") {
            throw new Error("Expected Usage report");
          }
          return result;
        };
        report = {
          members,
          slice: run().then(async ({ value, checks }) => {
            if (!checks?.length) {
              return value;
            }
            await params.verifySearch(rows, checks);
            return options.verifiedNames
              ? params.read(
                  async () => (await run()).value,
                  () => value,
                )
              : value;
          }),
        };
      }
      return report.slice;
    },
    covers: (rows) => report?.members === usageOverviewMembers(rows, contextAffectsQuery),
    local: (rows) =>
      buildUsageOverviewReport(usageOverviewReportInput({ rows, usage, options, dayBucket })),
  };
}

export function withVisibleUsageOverviewRows(
  slice: UsageOverviewSlice,
  visible: readonly SessionUsageEntry[],
): UsageOverviewSlice {
  const requestedKeys = new Set([
    ...slice.sessions.map((row) => row.key),
    ...slice.overview.selectedRows.map((row) => row.key),
  ]);
  const byKey = new Map<string, SessionUsageEntry>();
  for (const row of visible) {
    if (requestedKeys.has(row.key)) {
      byKey.set(usageOverviewRowKey(row), row);
    }
  }
  const restore = (row: SessionUsageEntry): SessionUsageEntry =>
    withUsageRowAttribution(
      Object.assign({}, byKey.get(usageOverviewRowKey(row)) ?? row, { usage: row.usage }),
      { preserveRecordedUsage: true },
    );
  slice.sessions = slice.sessions.map(restore);
  slice.overview.selectedRows = slice.overview.selectedRows.map(restore);
  return slice;
}
