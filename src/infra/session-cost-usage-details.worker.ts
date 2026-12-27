import type { ModelCostConfig } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import {
  runTranscriptSelectionScratchTransaction,
  withTranscriptSelectionScratch,
} from "../config/sessions/session-accessor.sqlite-archive-selection.js";
import {
  streamSessionTranscriptHydration,
  type SessionTranscriptHydrationConsumer,
} from "../config/sessions/session-transcript-hydration.worker.js";
import { runWithSessionTranscriptReadFence } from "../config/sessions/session-transcript-read-fence.js";
import { streamSessionTranscriptLines } from "../config/sessions/transcript-stream.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
} from "./kysely-sync.js";
import {
  foldSessionUsageTimeSeries,
  isSessionLogRole,
  renderSessionLogPreview,
  completeEntryCost,
  usagePointCost,
  usageTimestampMatcher,
} from "./session-cost-usage-details.js";
import { UsageMemoryLimitError } from "./session-cost-usage-expressions.js";
import {
  applyUsageCostEstimate,
  computeUsageTokenTotals,
  needsUsageCostEstimate,
  parseUsageCostTranscriptRecord,
  readLargeUsageCostTranscriptRecord,
} from "./session-cost-usage-pricing.js";
import { createSqliteUsageSelection } from "./session-cost-usage-sqlite-selection.js";
import type {
  UsageCostWorkerDatabase,
  UsageDetailOperation,
} from "./session-cost-usage-worker.types.js";
import type { ParsedTranscriptEntry } from "./session-cost-usage.types.js";

type PricedUsage = Pick<
  ParsedTranscriptEntry,
  "costTotal" | "costBreakdown" | "provider" | "model"
> & { usage: NonNullable<ParsedTranscriptEntry["usage"]> };
type PriceKey = { provider?: string; model?: string };
type UsageDetailScratch = {
  usage_logs: { seq: number; ts: number };
  usage_points: { seq: number; ts: number; usage: string };
  nodes: { seq: number; control: number };
  reachable: { seq: number; depth: number; first_seed: number | null };
};

const MAX_RECORD_BYTES = 128 * 1024 * 1024;
const PRICE_BATCH = 128;

function pickUsage(entry: ParsedTranscriptEntry | null): PricedUsage | undefined {
  if (entry?.usage) {
    const { usage, costTotal, costBreakdown, provider, model } = entry;
    return { usage, costTotal, costBreakdown, provider, model };
  }
  return undefined;
}

function readStoredUsage(encoded: string): PricedUsage {
  const stored: unknown = JSON.parse(encoded);
  if (!isRecord(stored) || !isRecord(stored.usage)) {
    throw new Error("Invalid usage detail scratch row");
  }
  const usage = pickUsage(
    parseUsageCostTranscriptRecord({
      message: {
        role: "assistant",
        usage: { ...stored.usage, cost: stored.costBreakdown },
        provider: stored.provider,
        model: stored.model,
      },
    }),
  );
  if (!usage) {
    throw new Error("Missing usage in detail scratch row");
  }
  return {
    ...usage,
    costTotal: typeof stored.costTotal === "number" ? stored.costTotal : undefined,
  };
}

function takeLogPreview(event: Record<string, unknown>) {
  const preview = renderSessionLogPreview(event);
  if (!preview) {
    return undefined;
  }
  const entry = parseUsageCostTranscriptRecord(event, () => {});
  return {
    preview: { timestamp: entry?.timestamp?.getTime() ?? 0, ...preview },
    usage: preview.role === "assistant" ? pickUsage(entry) : undefined,
  };
}

export async function readUsageDetailInWorker(params: {
  operation: UsageDetailOperation;
  target: (agentId: string, storePath: string) => UsageCostWorkerDatabase;
  readDatabase: <T>(database: UsageCostWorkerDatabase, read: () => Promise<T>) => Promise<T>;
  env: NodeJS.ProcessEnv;
  control: WorkerTaskControl;
  resolveCosts: (keys: PriceKey[]) => Promise<Array<ModelCostConfig | undefined>>;
}) {
  const { operation, control, target, readDatabase, env, resolveCosts } = params;
  const checkProgress = () => control.throwIfCancelled();
  const marker = parseSqliteSessionFileMarker(operation.sessionFile);
  const price = async (entries: Array<PricedUsage | undefined>) => {
    const pending = entries.filter(
      (entry): entry is PricedUsage =>
        entry !== undefined &&
        needsUsageCostEstimate({
          ...entry,
          toolNames: [],
          toolResultCounts: { total: 0, errors: 0 },
        }),
    );
    if (pending.length) {
      const prices = await resolveCosts(
        pending.map(({ provider, model }) => ({ provider, model })),
      );
      pending.forEach((entry, index) => {
        const priced = applyUsageCostEstimate(
          { ...entry, toolNames: [], toolResultCounts: { total: 0, errors: 0 } },
          () => prices[index],
        );
        entry.costTotal = priced.costTotal;
        entry.costBreakdown = priced.costBreakdown;
      });
    }
  };
  const buildLogs = async (chosen: Array<NonNullable<ReturnType<typeof takeLogPreview>>>) => {
    for (let start = 0; start < chosen.length; start += PRICE_BATCH) {
      await price(chosen.slice(start, start + PRICE_BATCH).map((row) => row.usage));
    }
    return {
      kind: "logs" as const,
      logs: chosen.map(({ preview, usage }) => ({
        ...preview,
        tokens: usage?.usage ? computeUsageTokenTotals(usage.usage).totalTokens : undefined,
        cost: usage ? completeEntryCost(usage) : undefined,
      })),
    };
  };
  const readLegacy = async (consume: (json: string) => void, bestEffort = false) => {
    try {
      for await (const line of streamSessionTranscriptLines(operation.sessionFile, {
        bytes: MAX_RECORD_BYTES,
        error: () => new UsageMemoryLimitError(),
      })) {
        checkProgress();
        try {
          consume(line);
        } catch (error) {
          if (!(error instanceof SyntaxError)) {
            throw error;
          }
        }
      }
    } catch (error) {
      if (!bestEffort || error instanceof UsageMemoryLimitError) {
        throw error;
      }
      control.throwIfCancelled();
    }
  };
  if (!marker && operation.kind === "logs") {
    let recent: Array<NonNullable<ReturnType<typeof takeLogPreview>>> = [];
    const { limit } = operation;
    const order = (a: (typeof recent)[number], b: (typeof recent)[number]) =>
      a.preview.timestamp - b.preview.timestamp;
    await readLegacy((line) => {
      const event: unknown = JSON.parse(line);
      const row = isRecord(event) ? takeLogPreview(event) : undefined;
      if (row) {
        recent.push(structuredClone(row));
        if (recent.length > 2 * limit) {
          recent = recent.toSorted(order).slice(-limit);
        }
      }
    }, true);
    return buildLogs(recent.toSorted(order).slice(-limit));
  }
  return withTranscriptSelectionScratch(async (scratch) => {
    const selection = marker ? createSqliteUsageSelection(scratch, checkProgress) : undefined;
    const query = getNodeSqliteKysely<UsageDetailScratch>(scratch);
    if (operation.kind === "logs") {
      executeSqliteQuerySync(
        scratch,
        query.schema
          .createTable("usage_logs")
          .addColumn("seq", "integer", (column) => column.primaryKey())
          .addColumn("ts", "integer", (column) => column.notNull()),
      );
    } else {
      executeSqliteQuerySync(
        scratch,
        query.schema
          .createTable("usage_points")
          .addColumn("seq", "integer", (column) => column.primaryKey())
          .addColumn("ts", "integer", (column) => column.notNull())
          .addColumn("usage", "text", (column) => column.notNull()),
      );
    }
    const insertLog =
      operation.kind === "logs"
        ? prepareSqliteQuerySync<UsageDetailScratch["usage_logs"]>(scratch, (bind) =>
            query.insertInto("usage_logs").values({
              seq: bind((row) => row.seq),
              ts: bind((row) => row.ts),
            }),
          )
        : undefined;
    const insertPoint =
      operation.kind === "timeseries"
        ? prepareSqliteQuerySync<UsageDetailScratch["usage_points"]>(scratch, (bind) =>
            query.insertInto("usage_points").values({
              seq: bind((row) => row.seq),
              ts: bind((row) => row.ts),
              usage: bind((row) => row.usage),
            }),
          )
        : undefined;
    const matchesTimestamp = usageTimestampMatcher(
      operation.kind === "timeseries" ? operation.filter : undefined,
    );
    const logs: UsageDetailScratch["usage_logs"][] = [];
    const points: UsageDetailScratch["usage_points"][] = [];
    const flush = () => {
      if (logs.length || points.length) {
        runTranscriptSelectionScratchTransaction(scratch, () => {
          for (const log of logs) {
            insertLog?.(log);
          }
          for (const point of points) {
            insertPoint?.(point);
          }
        });
        logs.length = 0;
        points.length = 0;
      }
    };
    let visited = 0;
    let pointCount = 0;
    const appendPoint = (entry: ParsedTranscriptEntry) => {
      const ts = entry.timestamp?.getTime();
      const usage = pickUsage(entry);
      if (ts && usage && matchesTimestamp(ts)) {
        points.push({ seq: ++pointCount, ts, usage: JSON.stringify(usage) });
        if (points.length === PRICE_BATCH) {
          flush();
        }
      }
    };
    const append = (json: string, seq = visited + 1) => {
      if (++visited % 128 === 0) {
        checkProgress();
      }
      const projected =
        json.length > 16 * 1024
          ? readLargeUsageCostTranscriptRecord(json, false)
          : { event: JSON.parse(json) as unknown, usage: undefined };
      const { event } = projected;
      if (!isRecord(event)) {
        return;
      }
      const usage =
        projected.usage === undefined
          ? parseUsageCostTranscriptRecord(event, () => {})
          : projected.usage;
      if (operation.kind === "timeseries") {
        if (selection) {
          selection.append(seq, event, usage?.usage ? usage : null);
        } else if (usage) {
          appendPoint(usage);
        }
        return;
      }
      selection?.append(seq, event, null);
      if (isRecord(event.message) && isSessionLogRole(event.message.role)) {
        logs.push({
          seq,
          ts: usage?.timestamp?.getTime() ?? 0,
        });
        if (logs.length === PRICE_BATCH) {
          flush();
        }
      }
    };
    function* selectedLogIds(): Generator<number> {
      flush();
      const visibility = selection?.select("visibility").visibility;
      if (visibility === "empty") {
        return;
      }
      const latest = query
        .selectFrom("usage_logs as logs")
        .select("logs.seq")
        .orderBy("logs.ts", "desc");
      for (const { seq } of iterateSqliteQuerySync(
        scratch,
        visibility === "active"
          ? latest
              .innerJoin("reachable", "reachable.seq", "logs.seq")
              .innerJoin("nodes", "nodes.seq", "logs.seq")
              .where("reachable.first_seed", "=", 0)
              .where("nodes.control", "=", 0)
              .orderBy("reachable.depth", "desc")
          : latest.orderBy("logs.seq", "desc"),
      )) {
        yield seq;
      }
    }
    const decodeRecords = (
      consume: (record: string, seq: number) => void,
    ): SessionTranscriptHydrationConsumer => {
      let decoder: TextDecoder | undefined;
      let text = "";
      let bytes = 0;
      return (chunk) => {
        decoder ??= new TextDecoder(chunk.encoding, { ignoreBOM: true });
        for (const { data, endOfEvent, seq } of chunk.frames) {
          bytes += data.byteLength;
          if (bytes > MAX_RECORD_BYTES) {
            throw new UsageMemoryLimitError();
          }
          text += decoder.decode(data, { stream: !endOfEvent });
          if (endOfEvent) {
            if (seq === undefined) {
              throw new Error("Missing usage transcript event sequence");
            }
            consume(text, seq);
            text = "";
            bytes = 0;
          }
        }
      };
    };
    let chosen: Array<NonNullable<ReturnType<typeof takeLogPreview>>> = [];
    if (marker) {
      const database = target(marker.agentId, marker.storePath);
      const scope = {
        agentId: marker.agentId,
        sessionId: marker.sessionId,
        storePath: database.path,
        env,
      };
      await readDatabase(database, () =>
        runWithSessionTranscriptReadFence(operation.admission, () =>
          streamSessionTranscriptHydration(
            {
              kind: "transcript-hydration",
              database,
              expectedIdentity: operation.expectedIdentity,
              includeEventJson: true,
              target: scope,
              resolvedScope: { ...scope, path: database.path, databaseAgentId: database.agentId },
            },
            decodeRecords(append),
            control,
            undefined,
            undefined,
            {
              byteLimit: MAX_RECORD_BYTES,
              replay:
                operation.kind === "logs"
                  ? async (readSelected) => {
                      const replay = async (ids: number[]) => {
                        const replayed = new Map<
                          number,
                          NonNullable<ReturnType<typeof takeLogPreview>>
                        >();
                        await readSelected(
                          ids,
                          decodeRecords((json, seq) => {
                            const event: unknown = JSON.parse(json);
                            const log = isRecord(event) ? takeLogPreview(event) : undefined;
                            if (log) {
                              replayed.set(seq, structuredClone(log));
                            }
                          }),
                        );
                        const remaining = operation.limit - chosen.length;
                        chosen.push(
                          ...ids.flatMap((seq) => replayed.get(seq) ?? []).slice(0, remaining),
                        );
                      };
                      let batch: number[] = [];
                      for (const seq of selectedLogIds()) {
                        batch.push(seq);
                        if (batch.length === Math.min(PRICE_BATCH, operation.limit)) {
                          await replay(batch);
                          batch = [];
                          if (chosen.length === operation.limit) {
                            break;
                          }
                        }
                      }
                      if (batch.length) {
                        await replay(batch);
                      }
                      chosen = chosen.toReversed();
                    }
                  : undefined,
            },
          ),
        ),
      );
    } else {
      await readLegacy(append);
    }
    if (operation.kind === "logs") {
      return buildLogs(chosen);
    }
    if (selection) {
      for (const entry of selection.select("timeline").entries) {
        appendPoint(entry);
      }
    }
    flush();
    const sortedPoints = iterateSqliteQuerySync(
      scratch,
      query.selectFrom("usage_points").select(["ts", "usage"]).orderBy("ts").orderBy("seq"),
    );
    function* batches() {
      let batch: Array<{ timestamp: number; usage: PricedUsage }> = [];
      for (const row of sortedPoints) {
        batch.push({ timestamp: row.ts, usage: readStoredUsage(row.usage) });
        if (batch.length === PRICE_BATCH) {
          yield batch;
          batch = [];
        }
      }
      if (batch.length) {
        yield batch;
      }
    }
    async function* pricedPoints() {
      for (const batch of batches()) {
        checkProgress();
        await price(batch.map(({ usage }) => usage));
        for (const { timestamp, usage } of batch) {
          yield { timestamp, ...computeUsageTokenTotals(usage.usage), ...usagePointCost(usage) };
        }
      }
    }
    return {
      kind: "timeseries" as const,
      timeseries: await foldSessionUsageTimeSeries(
        operation.sessionId,
        pricedPoints(),
        pointCount,
        operation.maxPoints,
      ),
    };
  });
}
