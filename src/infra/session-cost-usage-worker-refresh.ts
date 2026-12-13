import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay, setImmediate as yieldImmediate } from "node:timers/promises";
import type { ModelCostConfig } from "@openclaw/llm-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import {
  openSessionArchiveDecodedStream,
  SESSION_ARCHIVE_ZSTD_SUFFIX,
} from "../config/sessions/archive-compression.js";
import {
  parseSqliteSessionFileMarker,
  type SqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import { withTranscriptSelectionScratch } from "../config/sessions/session-accessor.sqlite-archive-selection.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { iterateSessionColdRecords } from "../config/sessions/session-cold-storage-chunks.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import {
  MAX_COMPRESSED_EVENT_BYTES,
  readTranscriptPayload,
} from "../config/sessions/transcript-payload-read.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { sha256Base64Url } from "./crypto-digest.js";
import { iterateSqliteQuerySync } from "./kysely-sync.js";
import { boundedUsagePayload, UsageMemoryLimitError } from "./session-cost-usage-expressions.js";
import {
  parseUsageCostTranscriptRecord,
  readLargeUsageCostTranscriptRecord,
} from "./session-cost-usage-pricing.js";
import type { UsageCostRollupEntry } from "./session-cost-usage-rollup-codec.js";
import { createUsageRollupScan } from "./session-cost-usage-rollup-scan.js";
import { appendSessionUsageRollupContribution } from "./session-cost-usage-rollup.js";
import { createSqliteUsageQuarterFold } from "./session-cost-usage-sqlite-quarter-fold.js";
import { createSqliteUsageSelection } from "./session-cost-usage-sqlite-selection.js";
import type { UsageCostWorkerDatabase } from "./session-cost-usage-worker.types.js";
import type { ParsedTranscriptEntry, UsageCostTranscriptFile } from "./session-cost-usage.types.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";
import { readThreadDiskReadBytes } from "./thread-disk-io.js";

const USAGE_READ_BYTES_PER_SECOND = 16 * 1024 * 1024;
const USAGE_FIELD_PROJECTION_BYTES = 256 * 1024;
const USAGE_LEGACY_RECORD_BYTES = 64 * 1024 * 1024;
export const USAGE_REPLAY_BYTES = 16 * 1024 * 1024;

type ConsumeUsageEvent = (
  seq: number,
  event: unknown,
  usage?: ParsedTranscriptEntry | null,
  anchorHash?: string,
) => void;

/** Read bounded transcript pages and release native custody before pacing the next read. */
export function createUsageCostTranscriptReader(params: {
  target: (agentId: string, storePath: string) => UsageCostWorkerDatabase;
  readStore: <T>(agentId: string, storePath: string, read: () => T) => Promise<T>;
  readFacts: (marker: SqliteSessionFileMarker) => { cold: boolean } | undefined;
  control: WorkerTaskControl;
  env: NodeJS.ProcessEnv;
  cooperativePacing?: boolean;
}) {
  const { target, readStore, readFacts, control, env, cooperativePacing } = params;
  let previousReadBytes = readThreadDiskReadBytes();
  let residentPayloadDue = 0;
  const yieldOptions = { signal: control.signal };
  const yieldRead = async (
    bytes: number,
    startedAt: number,
    kind: "payload" | "stats" = "payload",
  ) => {
    control.throwIfCancelled();
    const readBytes = readThreadDiskReadBytes();
    const physicalBytes =
      readBytes !== undefined && previousReadBytes !== undefined && readBytes >= previousReadBytes
        ? readBytes - previousReadBytes
        : undefined;
    previousReadBytes = readBytes;
    if (!cooperativePacing || physicalBytes !== 0) {
      // Keep the per-page timer and unknown-accounting fallback. Time still owed to
      // an earlier resident payload cannot also pay for this page's physical reads.
      const pacedBytes =
        kind === "stats" && physicalBytes === 0 ? 0 : Math.max(bytes, physicalBytes ?? 0);
      const pacedStart = Math.max(startedAt, residentPayloadDue);
      await delay(
        Math.max(
          1,
          (pacedBytes / USAGE_READ_BYTES_PER_SECOND) * 1000 - (performance.now() - pacedStart),
        ),
        undefined,
        yieldOptions,
      );
    } else if (kind === "stats") {
      // Resident scalar reads have no byte budget due but still yield native custody.
      await yieldImmediate(undefined, yieldOptions);
    } else {
      // Charge this page from its start, or the last unpaid deadline. Idle time cannot
      // buy credit, and after yielding at most a sub-millisecond byte budget carries over.
      residentPayloadDue =
        Math.max(residentPayloadDue, startedAt) + (bytes / USAGE_READ_BYTES_PER_SECOND) * 1000;
      let waitMs = residentPayloadDue - performance.now();
      if (waitMs < 1) {
        await yieldImmediate(undefined, yieldOptions);
      } else {
        do {
          await delay(waitMs, undefined, yieldOptions);
          waitMs = residentPayloadDue - performance.now();
        } while (waitMs >= 1);
      }
    }
    control.throwIfCancelled();
  };
  const settleReadPacing = async () => {
    // Don't leave a final fractional budget unpaid when the refresh task yields its slot.
    let waitMs = residentPayloadDue - performance.now();
    while (waitMs > 0) {
      control.throwIfCancelled();
      await delay(Math.ceil(waitMs), undefined, yieldOptions);
      waitMs = residentPayloadDue - performance.now();
    }
    control.throwIfCancelled();
  };
  const readRows = async (
    marker: SqliteSessionFileMarker,
    afterSeq: number,
    throughSeq: number,
    consume: ConsumeUsageEvent,
  ): Promise<number> => {
    if (throughSeq <= afterSeq) {
      return afterSeq;
    }
    const database = target(marker.agentId, marker.storePath);
    const startedAt = performance.now();
    let bytes = 0;
    const append = (seq: number, json: string, size: number) => {
      const rawAnchor = seq === throughSeq && size > USAGE_REPLAY_BYTES;
      if (size > USAGE_FIELD_PROJECTION_BYTES && (seq !== throughSeq || rawAnchor)) {
        const { event, usage } = readLargeUsageCostTranscriptRecord(json);
        consume(seq, event, usage, rawAnchor ? sha256Base64Url(json) : undefined);
      } else {
        consume(seq, JSON.parse(json));
      }
      bytes += size;
    };
    const resultSeq = await readStore(marker.agentId, marker.storePath, () => {
      const result = withOpenClawAgentDatabaseReadOnly(
        (opened) => {
          if (readFacts(marker)?.cold) {
            const lastSeq = runSqliteReadSnapshotSync(opened.db, () => {
              const archive = readSessionColdTranscript(opened.db, marker.sessionId);
              if (!archive) {
                return undefined;
              }
              let last = afterSeq;
              // Exhaust every chunk before publishing; the decoder verifies totals at EOF.
              for (const record of iterateSessionColdRecords(opened.db, database.path, archive)) {
                control.throwIfCancelled();
                if (
                  record.kind === "event" &&
                  record.row.seq > afterSeq &&
                  record.row.seq <= throughSeq
                ) {
                  append(
                    record.row.seq,
                    record.row.event_json,
                    Buffer.byteLength(record.row.event_json),
                  );
                  last = record.row.seq;
                }
              }
              return last;
            });
            if (lastSeq !== undefined) {
              return lastSeq;
            }
          }
          const query = getSessionKysely(opened.db)
            .selectFrom("transcript_events")
            .select(["seq", "event_utf8_bytes"])
            .select((eb) => {
              const text = eb.fn<number>("octet_length", ["event_json"]);
              const compressed = eb.fn<number>("length", ["event_zstd"]);
              return [
                boundedUsagePayload(eb.ref("event_json"), text, USAGE_LEGACY_RECORD_BYTES).as(
                  "event_json",
                ),
                boundedUsagePayload(
                  eb.ref("event_zstd"),
                  compressed,
                  MAX_COMPRESSED_EVENT_BYTES,
                ).as("event_zstd"),
                text.as("text_bytes"),
                compressed.as("compressed_bytes"),
              ];
            })
            .where("session_id", "=", marker.sessionId)
            .where("seq", ">", afterSeq)
            .where("seq", "<=", throughSeq)
            .orderBy("seq", "asc")
            .limit(1_024);
          let lastSeq = afterSeq;
          // Bound each hot page; the consumer retains only usage and navigation fields.
          for (const row of iterateSqliteQuerySync(opened.db, query)) {
            // Decode only after the stored size admits this row to the current page.
            if (
              row.text_bytes > USAGE_LEGACY_RECORD_BYTES ||
              row.compressed_bytes > MAX_COMPRESSED_EVENT_BYTES
            ) {
              throw new UsageMemoryLimitError();
            }
            const size = row.event_utf8_bytes ?? row.text_bytes ?? 0;
            const large = size > USAGE_REPLAY_BYTES;
            if (!large && lastSeq > afterSeq && bytes + size > 8 * 1024 * 1024) {
              break;
            }
            append(row.seq, readTranscriptPayload(row), size);
            lastSeq = row.seq;
            if (large) {
              break;
            }
          }
          return lastSeq;
        },
        { ...database, env },
      );
      return result.found ? result.value : afterSeq;
    });
    await yieldRead(bytes, startedAt);
    return resultSeq;
  };
  return { readRows, yieldRead, settleReadPacing };
}

/** Reuse resolved model prices across the bounded pages of one worker operation. */
export function createUsageCostWorkerPriceResolver(
  resolveMissing: (
    pairs: Array<{ provider?: string; model?: string }>,
  ) => Promise<Array<ModelCostConfig | undefined>>,
  maxCachedPrices = Infinity,
) {
  const prices = new Map<string, ModelCostConfig | undefined>();
  return async (pairs: Array<{ provider?: string; model?: string }>) => {
    if (prices.size + pairs.length > maxCachedPrices) {
      prices.clear();
    }
    const missing = new Map(
      pairs
        .filter((pair) => !prices.has(JSON.stringify(pair)))
        .map((pair) => [JSON.stringify(pair), pair]),
    );
    if (missing.size > 0) {
      const keys = [...missing.keys()];
      const costs = await resolveMissing([...missing.values()]);
      keys.forEach((key, index) => prices.set(key, costs[index]));
    }
    return pairs.map((pair) => prices.get(JSON.stringify(pair)));
  };
}

const USAGE_COST_FILE_ANCHOR_BYTES = 4096;

async function readJsonlAnchorHash(filePath: string, offset: number): Promise<string | undefined> {
  const start = Math.max(0, offset - USAGE_COST_FILE_ANCHOR_BYTES);
  const length = offset - start;
  if (length === 0) {
    return sha256Base64Url("");
  }
  const handle = await fs.promises.open(filePath, "r").catch(() => null);
  if (!handle) {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return bytesRead === length ? sha256Base64Url(buffer) : undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// A compressed archive can expand far past its stored size. Past this many bytes, an
// archive record keeps its JSON structure but only the start of each long string, so
// usage, cost, and tree fields survive while inlined media or tool output does not.
const USAGE_COST_MAX_ARCHIVE_RECORD_BYTES = 32 * 1024 * 1024;
const PRUNED_STRING_BYTES = 1024;

/** Copies JSON bytes while truncating string values; state spans fragments. */
function createJsonStringPruner() {
  const output: Buffer[] = [];
  let outputBytes = 0;
  let inString = false;
  let stringBytes = 0;
  let escaped = false;
  let unicodeDigits = 0;
  // An escape sequence is kept or dropped whole so the result stays valid JSON.
  let keepEscape = true;
  // Copy kept runs: a view would keep its whole decoded chunk alive.
  const keepRun = (bytes: Buffer, start: number, end: number) => {
    if (end > start) {
      output.push(Buffer.from(bytes.subarray(start, end)));
      outputBytes += end - start;
    }
  };
  return {
    get bytes() {
      return outputBytes;
    },
    push(bytes: Buffer) {
      let runStart = 0;
      let keeping = true;
      for (let index = 0; index < bytes.length; index += 1) {
        const byte = bytes[index]!;
        let keep = true;
        if (!inString) {
          if (byte === 0x22) {
            inString = true;
            stringBytes = 0;
          }
        } else if (unicodeDigits > 0) {
          unicodeDigits -= 1;
          keep = keepEscape;
        } else if (escaped) {
          escaped = false;
          unicodeDigits = byte === 0x75 ? 4 : 0;
          keep = keepEscape;
        } else if (byte === 0x5c) {
          escaped = true;
          keepEscape = stringBytes < PRUNED_STRING_BYTES;
          keep = keepEscape;
          stringBytes += 1;
        } else if (byte === 0x22) {
          inString = false;
        } else {
          keep = stringBytes < PRUNED_STRING_BYTES;
          stringBytes += 1;
        }
        if (keep !== keeping) {
          if (keeping) {
            keepRun(bytes, runStart, index);
          } else {
            runStart = index;
          }
          keeping = keep;
        }
      }
      if (keeping) {
        keepRun(bytes, runStart, bytes.length);
      }
    },
    take() {
      return Buffer.concat(output, outputBytes);
    },
  };
}

function parseJsonlRecord(line: Buffer): ParsedTranscriptEntry | null | undefined {
  const json = line.toString("utf8").trim();
  if (line.length > USAGE_FIELD_PROJECTION_BYTES) {
    try {
      const { event, usage } = readLargeUsageCostTranscriptRecord(json);
      if (usage !== undefined) {
        return usage;
      }
      return isRecord(event) ? parseUsageCostTranscriptRecord(event) : undefined;
    } catch {
      return undefined;
    }
  }
  const record = safeParseJsonRecord(json);
  return record && parseUsageCostTranscriptRecord(record);
}

async function scanJsonlRange(params: {
  filePath: string;
  /** Archive offsets count decoded bytes. */
  archive: boolean;
  startOffset: number;
  endOffset: number;
  checkProgress?: () => void;
  onRecord: (record: ParsedTranscriptEntry) => void | Promise<void>;
}): Promise<number> {
  if (params.endOffset <= params.startOffset) {
    return params.startOffset;
  }
  const stream = params.archive
    ? openSessionArchiveDecodedStream(params.filePath)
    : fs.createReadStream(params.filePath, {
        start: params.startOffset,
        end: params.endOffset - 1,
      });
  // Retain fragments until a line is complete; growing a contiguous carry buffer
  // would repeatedly copy and rescan large transcript records.
  const lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let pruner: ReturnType<typeof createJsonStringPruner> | undefined;
  const append = (fragment: Buffer) => {
    if (!params.archive && lineBytes + fragment.length > USAGE_LEGACY_RECORD_BYTES) {
      throw new UsageMemoryLimitError();
    }
    if (
      !pruner &&
      params.archive &&
      lineBytes + fragment.length > USAGE_COST_MAX_ARCHIVE_RECORD_BYTES
    ) {
      pruner = createJsonStringPruner();
      for (const chunk of lineChunks) {
        pruner.push(chunk);
      }
      lineChunks.length = 0;
      lineBytes = 0;
    }
    if (pruner) {
      pruner.push(fragment);
      if (pruner.bytes > USAGE_COST_MAX_ARCHIVE_RECORD_BYTES) {
        // Structure alone past the bound cannot come from a transcript writer.
        throw Object.assign(
          new RangeError(`Session archive ${params.filePath} has a record too large to account`),
          { code: "ERR_BUFFER_TOO_LARGE" },
        );
      }
      return;
    }
    lineChunks.push(fragment);
    lineBytes += fragment.length;
  };
  const takeRecord = () => {
    const line = pruner
      ? pruner.take()
      : lineChunks.length === 1
        ? lineChunks[0]!
        : Buffer.concat(lineChunks, lineBytes);
    const record = pruner || lineBytes > 0 ? parseJsonlRecord(line) : undefined;
    lineChunks.length = 0;
    lineBytes = 0;
    pruner = undefined;
    return record;
  };
  let chunkStart = params.startOffset;
  let processedOffset = params.startOffset;
  try {
    for await (const chunk of stream) {
      params.checkProgress?.();
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let lineStart = 0;
      for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, lineStart)) {
        append(bytes.subarray(lineStart, newline));
        const record = takeRecord();
        if (record !== undefined) {
          const pending = record && params.onRecord(record);
          if (pending) {
            await pending;
          }
        }
        processedOffset = chunkStart + newline + 1;
        lineStart = newline + 1;
      }
      if (lineStart < bytes.length) {
        append(bytes.subarray(lineStart));
      }
      chunkStart += bytes.length;
    }
    if (lineBytes > 0 || pruner) {
      const record = takeRecord();
      if (record !== undefined) {
        const pending = record && params.onRecord(record);
        if (pending) {
          await pending;
        }
        processedOffset = params.endOffset;
      }
    }
    return processedOffset;
  } finally {
    stream.destroy();
  }
}

type RollupScanInput = {
  file: UsageCostTranscriptFile;
  previous?: UsageCostRollupEntry;
  pricingFingerprint: string;
  resolveCosts: (
    pairs: Array<{ provider?: string; model?: string }>,
  ) => Promise<Array<ModelCostConfig | undefined>>;
  sqliteRollup: { kind: "quarters" } | { kind: "exact"; startMs: number; endMs: number };
  readGeneration: (marker: SqliteSessionFileMarker) => Promise<string | null | undefined>;
  readRows: (
    marker: SqliteSessionFileMarker,
    afterSeq: number,
    throughSeq: number,
    consume: ConsumeUsageEvent,
  ) => Promise<number>;
  checkProgress?: () => void;
};

async function scanJsonlUsageRollup(
  params: RollupScanInput,
  database?: DatabaseSync,
): Promise<UsageCostRollupEntry> {
  const previousCheckpoint =
    params.previous?.checkpoint.kind === "jsonl" ? params.previous.checkpoint : undefined;
  // Archives are read from their durable source: freshness, identity, and the
  // checkpoint all describe the compressed file, which is never appended to.
  const archive = params.file.sourcePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX);
  const readPath = archive ? params.file.sourcePath : params.file.filePath;
  const identityMatches =
    !archive &&
    previousCheckpoint &&
    previousCheckpoint.device === params.file.device &&
    previousCheckpoint.inode === params.file.inode &&
    previousCheckpoint.parsedOffset <= params.file.size &&
    params.file.size > previousCheckpoint.observedSize;
  const previousAnchor = identityMatches
    ? await readJsonlAnchorHash(params.file.filePath, previousCheckpoint.parsedOffset)
    : undefined;
  const appendOnly = Boolean(
    identityMatches && previousAnchor === previousCheckpoint?.anchorHash && params.previous,
  );
  const startOffset = appendOnly ? (previousCheckpoint?.parsedOffset ?? 0) : 0;
  const scan = createUsageRollupScan({ ...params, appendOnly });
  const fold =
    database && createSqliteUsageQuarterFold(database, scan.rollup, params.checkProgress);
  // Project each record to its compact usage entry before batching, so a batch never
  // retains message bodies.
  let pendingEntries: ParsedTranscriptEntry[] = [];
  const scannedOffset = await scanJsonlRange({
    filePath: readPath,
    archive,
    startOffset,
    endOffset: params.file.size,
    checkProgress: params.checkProgress,
    onRecord: (entry) => {
      pendingEntries.push(entry);
      if (pendingEntries.length === 128) {
        const batch = pendingEntries;
        pendingEntries = [];
        return scan.addEntries(batch, undefined, fold?.add);
      }
      return undefined;
    },
  });
  await scan.addEntries(pendingEntries, undefined, fold?.add);
  fold?.finish();
  const processedOffset = archive ? params.file.size : scannedOffset;
  const postStats = await fs.promises.stat(readPath);
  if (
    postStats.dev !== params.file.device ||
    postStats.ino !== params.file.inode ||
    postStats.size < params.file.size
  ) {
    throw new Error(`transcript changed identity while scanning: ${readPath}`);
  }
  const anchorHash = await readJsonlAnchorHash(readPath, processedOffset);
  if (!anchorHash) {
    throw new Error(`transcript checkpoint unavailable: ${readPath}`);
  }
  return scan.finish({
    kind: "jsonl",
    parsedOffset: processedOffset,
    observedSize: params.file.size,
    observedMtimeMs: params.file.mtimeMs,
    device: params.file.device ?? 0,
    inode: params.file.inode ?? 0,
    anchorHash,
  });
}

function sqliteCheckpointAnchorHash(event: unknown): string {
  return sha256Base64Url(JSON.stringify(event));
}

async function scanSqliteUsageRollup(params: RollupScanInput): Promise<UsageCostRollupEntry> {
  const scope = parseSqliteSessionFileMarker(params.file.filePath);
  if (!scope) {
    throw new Error(`invalid SQLite transcript marker: ${params.file.filePath}`);
  }
  const maxSeq = params.file.maxSeq ?? 0;
  const eventCount = params.file.eventCount ?? 0;
  // The transcript owner changes this existing watermark on rewrites. Read it
  // once, rather than rereading old payloads to guess whether the prefix survived.
  const generation = await params.readGeneration(scope);
  const previousCheckpoint =
    params.previous?.checkpoint.kind === "sqlite" ? params.previous.checkpoint : undefined;
  const appendCandidate = Boolean(
    params.previous &&
    previousCheckpoint &&
    generation !== undefined &&
    previousCheckpoint.generation === generation &&
    previousCheckpoint.maxSeq < maxSeq &&
    previousCheckpoint.eventCount < eventCount,
  );
  // Full scans start before seq 0: the session header carries the inherited-history marker.
  const afterSeq = appendCandidate ? (previousCheckpoint?.maxSeq ?? 0) : eventCount > 0 ? -1 : 0;
  return withTranscriptSelectionScratch(async (database) => {
    const selection = createSqliteUsageSelection(database, params.checkProgress);
    let anchorHash = sha256Base64Url("");
    const readRange = async (startSeq: number, endSeq: number) => {
      let after = startSeq;
      while (after < endSeq) {
        params.checkProgress?.();
        const lastSeq = await params.readRows(
          scope,
          after,
          endSeq,
          (seq, event, usage, rawAnchor) => {
            selection.append(seq, event, usage);
            if (seq === maxSeq) {
              anchorHash = rawAnchor ?? sqliteCheckpointAnchorHash(event);
            }
          },
        );
        params.checkProgress?.();
        if (lastSeq <= after) {
          throw new Error("SQLite transcript changed while scanning: " + params.file.filePath);
        }
        after = lastSeq;
      }
    };
    await readRange(afterSeq, maxSeq);
    const continuation = appendCandidate
      ? selection.continuation(previousCheckpoint?.visibleLeafId)
      : undefined;
    if (!continuation && afterSeq > 0) {
      // Rewinds and branches need prefix navigation; the suffix is already staged.
      await readRange(-1, afterSeq);
    }
    const { entries, timing, visibleLeafId } = continuation
      ? { ...continuation, timing: undefined }
      : selection.select("rollup");
    const scan = createUsageRollupScan({ ...params, appendOnly: continuation !== undefined });
    const mode = params.sqliteRollup;
    if (mode.kind === "quarters") {
      const fold = createSqliteUsageQuarterFold(database, scan.rollup, params.checkProgress);
      await scan.addEntries(entries, timing, fold.add);
      fold.finish();
    } else {
      await scan.addEntries(entries, timing, (contribution) => {
        const timestamp = contribution.timestamp;
        if (timestamp === undefined || (timestamp >= mode.startMs && timestamp <= mode.endMs)) {
          appendSessionUsageRollupContribution(scan.rollup, contribution);
        }
      });
    }
    // A concurrent rewrite changes the generation and invalidates this derived checkpoint.
    return scan.finish({
      kind: "sqlite",
      maxSeq,
      eventCount,
      size: params.file.size,
      mtimeMs: params.file.mtimeMs,
      anchorHash,
      ...(generation !== undefined ? { generation } : {}),
      ...(visibleLeafId ? { visibleLeafId } : {}),
    });
  });
}

export async function scanUsageCostRollupInWorker(
  params: RollupScanInput,
): Promise<UsageCostRollupEntry> {
  params.checkProgress?.();
  return params.file.kind === "sqlite"
    ? scanSqliteUsageRollup(params)
    : params.sqliteRollup.kind === "quarters"
      ? withTranscriptSelectionScratch((db) => scanJsonlUsageRollup(params, db))
      : scanJsonlUsageRollup(params);
}
