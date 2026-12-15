import { hash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync, linkSync, rmSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress } from "node:zlib";
import { hasErrnoCode } from "../infra/errno.js";
import { SqliteJsonlReadBudgetExceededError } from "../infra/sqlite-jsonl-budget-error.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import {
  readTrajectoryPayload,
  trajectoryCompressionOptions,
  MIN_COMPRESS_BYTES,
  MAX_COMPRESSED_TRAJECTORY_EVENT_BYTES,
} from "./runtime-payload.js";
import type {
  SerializedTrajectoryEvent,
  SqliteTrajectoryRuntimeReadScope,
} from "./runtime-store.contract.js";
import type { TrajectoryEvent } from "./types.js";

const compress = promisify(brotliCompress);
export const trajectoryLogQueue = new KeyedAsyncQueue();

export type LogRecord = {
  seq: number;
  runId: string | null;
  at: number;
  observed: number;
  bytes: number;
  marker?: "session.started" | "session.ended";
  cursor?: number;
  compressed?: boolean;
  escaped?: boolean;
  payload: string;
};

export type TrajectoryLog = {
  sessionId: string;
  importedDigest?: string;
  records: LogRecord[];
};

export function trajectoryLogPath(database: string, sessionId: string) {
  return path.join(database + ".trajectories", hash("sha256", sessionId) + ".log");
}

export async function trajectoryLogFiles(database: string) {
  const directory = database + ".trajectories";
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^[a-f0-9]{64}\.log$/.test(entry.name))
      .map((entry) => path.join(directory, entry.name));
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
}

function decodeLog(text: string, file: string): TrajectoryLog {
  const end = text.lastIndexOf("\n");
  const lines = text.slice(0, end).split("\n");
  const header: Omit<TrajectoryLog, "records"> = JSON.parse(lines.shift()!);
  if (end < 0 || path.basename(file) !== hash("sha256", header.sessionId) + ".log") {
    throw new Error("Incomplete or mismatched trajectory log");
  }
  const records = lines
    .flatMap((line) => line.split("\x1e"))
    .map((line) => {
      const separator = line.indexOf("\t");
      const meta: Omit<LogRecord, "payload"> = JSON.parse(line.slice(0, separator));
      return Object.assign(meta, { payload: line.slice(separator + 1) });
    });
  return { ...header, records };
}

export async function readTrajectoryLog(file: string) {
  try {
    return decodeLog(await readFile(file, "utf8"), file);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

export function readLogRecord(record: LogRecord) {
  if (!record.compressed) {
    return record.escaped ? String(JSON.parse(record.payload)) : record.payload;
  }
  return readTrajectoryPayload({
    event_codec: "br",
    event_payload: Buffer.from(record.payload, "base64"),
    event_json: "",
    event_utf8_bytes: record.bytes - 1,
  });
}

export async function encodeLogRecord(
  event: SerializedTrajectoryEvent,
  seq: number,
  observed: number,
): Promise<LogRecord> {
  const rawBytes = Buffer.byteLength(event.line);
  const at = Date.parse(event.ts);
  const encoded =
    rawBytes >= MIN_COMPRESS_BYTES && rawBytes <= MAX_COMPRESSED_TRAJECTORY_EVENT_BYTES
      ? await compress(event.line, trajectoryCompressionOptions)
      : undefined;
  const compressed =
    encoded && (encoded.byteLength * 4) / 3 <= rawBytes * 0.9 ? encoded : undefined;
  return {
    seq,
    runId: event.runId ?? null,
    at: Number.isFinite(at) ? at : observed,
    observed,
    marker:
      event.type === "session.started" || event.type === "session.ended" ? event.type : undefined,
    bytes: rawBytes + 1,
    compressed: compressed ? true : undefined,
    payload: compressed ? compressed.toString("base64") : event.line,
  };
}

function encodeRecords(records: LogRecord[]) {
  return (
    records.map(({ payload, ...meta }) => JSON.stringify(meta) + "\t" + payload).join("\x1e") + "\n"
  );
}

export async function appendLogBatch(
  file: string,
  records: LogRecord[],
  assertCurrent: () => void,
) {
  const batch = encodeRecords(records);
  const handle = await open(file, "r+");
  try {
    const { size } = await handle.stat();
    assertCurrent();
    try {
      const data = Buffer.from(batch);
      const { bytesWritten } = await handle.write(data, 0, data.length, size);
      if (bytesWritten !== data.length) {
        throw new Error("Incomplete trajectory log batch");
      }
      await handle.sync();
    } catch (error) {
      await handle.truncate(size);
      throw error;
    }
  } finally {
    await handle.close();
  }
}

function encodeLog({ records, ...header }: TrajectoryLog) {
  return JSON.stringify(header) + "\n" + (records.length ? encodeRecords(records) : "");
}

export async function publishTrajectoryLog(
  file: string,
  log: TrajectoryLog,
  assertCurrent: () => void,
) {
  const text = encodeLog(log);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, text, { mode: 0o600, flag: "wx", flush: true });
    assertCurrent();
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export function removeTrajectoryLog(database: string, sessionId: string) {
  try {
    unlinkSync(trajectoryLogPath(database, sessionId));
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
}

export function readTrajectoryLogSync(database: string, sessionId: string) {
  const file = trajectoryLogPath(database, sessionId);
  try {
    return decodeLog(readFileSync(file, "utf8"), file);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

export function copyTrajectoryLogForRepair(database: string, source: TrajectoryLog) {
  const file = trajectoryLogPath(database, source.sessionId);
  const records = source.records.map(({ cursor: _cursor, ...row }) => row);
  const text = encodeLog({ sessionId: source.sessionId, records });
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600, flush: true });
    linkSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readTrajectoryLogRows(
  database: string,
  scope: SqliteTrajectoryRuntimeReadScope & {
    afterSeq?: number;
    maxEvents?: number;
    tailEvents?: number;
  },
) {
  const log = readTrajectoryLogSync(database, scope.sessionId);
  if (!log) {
    return undefined;
  }
  let rows = log.records;
  if (scope.afterSeq !== undefined && Number.isFinite(scope.afterSeq)) {
    rows = rows.filter((row) => row.seq > scope.afterSeq!);
  }
  const limit =
    scope.maxEvents === undefined ? rows.length : Math.max(0, Math.floor(scope.maxEvents));
  if (scope.tailEvents !== undefined && Number.isFinite(scope.tailEvents)) {
    rows = rows.slice(
      Math.max(0, rows.length - Math.min(limit, Math.max(0, Math.floor(scope.tailEvents)))),
    );
  } else {
    if (
      scope.maxEventCount !== undefined &&
      scope.maxEventCount >= 0 &&
      rows.length > scope.maxEventCount
    ) {
      throw new Error(
        `Trajectory runtime store has too many events to export (${rows.length}; limit ${scope.maxEventCount})`,
      );
    }
    if (scope.maxEventBytes !== undefined && scope.maxEventBytes >= 0) {
      const bytes = rows.reduce((sum, row) => sum + row.bytes, -1);
      if (bytes > scope.maxEventBytes) {
        throw new SqliteJsonlReadBudgetExceededError(
          `Trajectory runtime store is too large to export (${bytes} bytes; limit ${scope.maxEventBytes})`,
        );
      }
    }
    rows = rows.slice(0, limit);
  }
  return rows.map((row) => ({
    seq: row.seq,
    event: JSON.parse(readLogRecord(row)) as TrajectoryEvent,
  }));
}
