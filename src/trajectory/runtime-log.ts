import { hash, randomUUID } from "node:crypto";
import {
  existsSync,
  closeSync,
  openSync,
  readSync,
  fstatSync,
  mkdirSync,
  createReadStream,
  unlinkSync,
  writeFileSync,
  linkSync,
  rmSync,
} from "node:fs";
import { mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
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

export const MIGRATION_SESSION_BATCH = 128;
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

export function hasTrajectoryLog(database: string, sessionId: string) {
  return existsSync(trajectoryLogPath(database, sessionId));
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

function decodeRecord(line: string): LogRecord {
  const separator = line.indexOf("\t");
  const meta: Omit<LogRecord, "payload"> = JSON.parse(line.slice(0, separator));
  return Object.assign(meta, { payload: line.slice(separator + 1) });
}

export async function readTrajectoryLog(file: string): Promise<TrajectoryLog | undefined> {
  try {
    let header: Omit<TrajectoryLog, "records"> | undefined;
    const records: LogRecord[] = [];
    let committed = -1;
    let carry = "";
    for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
      const text = carry + String(chunk);
      let start = 0;
      // oxlint-disable-next-line eslint/no-control-regex -- The on-disk record separator is ASCII 30.
      for (const match of text.matchAll(/[\n\x1e]/gu)) {
        const line = text.slice(start, match.index);
        if (header) {
          records.push(decodeRecord(line));
        } else {
          header = JSON.parse(line);
        }
        if (match[0] === "\n") {
          committed = records.length;
        }
        start = match.index + 1;
      }
      carry = text.slice(start);
    }
    if (
      committed < 0 ||
      !header ||
      path.basename(file) !== hash("sha256", header.sessionId) + ".log"
    ) {
      throw new Error("Incomplete or mismatched trajectory log");
    }
    records.length = committed;
    return { ...header, records };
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
  return records.map(({ payload, ...meta }) => JSON.stringify(meta) + "\t" + payload).join("\x1e");
}

export async function appendLogBatch(
  file: string,
  records: LogRecord[],
  assertCurrent: () => void,
) {
  const batch = encodeRecords(records) + "\n";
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

function* encodeLog({ records, ...header }: TrajectoryLog) {
  yield JSON.stringify(header);
  for (let offset = 0; offset < records.length; offset += 32) {
    yield "\x1e" + encodeRecords(records.slice(offset, offset + 32));
  }
  yield "\n";
}

export async function publishTrajectoryLog(
  file: string,
  log: TrajectoryLog,
  assertCurrent: () => void,
) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, encodeLog(log), { mode: 0o600, flag: "wx", flush: true });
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
    const fd = openSync(file, "r");
    try {
      return { sessionId, records: Array.from(reverseRecords(fd, sessionId)).toReversed() };
    } finally {
      closeSync(fd);
    }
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
    writeFileSync(temp, Buffer.concat(Array.from(text, (chunk) => Buffer.from(chunk))), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    linkSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function* reverseRecords(fd: number, sessionId: string) {
  let position = fstatSync(fd).size;
  let committed = false;
  let carry: Buffer = Buffer.alloc(0);
  while (position > 0) {
    const length = Math.min(position, 64 * 1024);
    position -= length;
    const buffer = Buffer.allocUnsafe(length + carry.length);
    if (readSync(fd, buffer, 0, length, position) !== length) {
      throw new Error("Trajectory log changed while reading");
    }
    carry.copy(buffer, length);
    let end = buffer.length;
    for (let i = length - 1; i >= 0; i--) {
      if (buffer[i] !== 10 && buffer[i] !== 30) {
        continue;
      }
      if (committed) {
        yield decodeRecord(buffer.toString("utf8", i + 1, end));
      } else if (buffer[i] === 10) {
        committed = true;
      }
      end = i;
    }
    carry = committed ? buffer.subarray(0, end) : Buffer.alloc(0);
  }
  if (!committed || JSON.parse(carry.toString("utf8")).sessionId !== sessionId) {
    throw new Error("Incomplete or mismatched trajectory log");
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
  let fd: number;
  try {
    fd = openSync(trajectoryLogPath(database, scope.sessionId), "r");
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  const rows: LogRecord[] = [];
  const limit = scope.maxEvents === undefined ? Infinity : Math.max(0, Math.floor(scope.maxEvents));
  const tail =
    scope.tailEvents !== undefined && Number.isFinite(scope.tailEvents)
      ? Math.min(limit, Math.max(0, Math.floor(scope.tailEvents)))
      : undefined;
  let bytes = -1;
  try {
    if (tail === 0) {
      return [];
    }
    for (const row of reverseRecords(fd, scope.sessionId)) {
      if (scope.afterSeq !== undefined && row.seq <= scope.afterSeq) {
        break;
      }
      rows.push(row);
      if (tail !== undefined) {
        if (rows.length === tail) {
          break;
        }
        continue;
      }
      if (
        scope.maxEventCount !== undefined &&
        scope.maxEventCount >= 0 &&
        rows.length > scope.maxEventCount
      ) {
        throw new Error(
          `Trajectory runtime store has too many events to export (${rows.length}; limit ${scope.maxEventCount})`,
        );
      }
      bytes += row.bytes;
      if (
        scope.maxEventBytes !== undefined &&
        scope.maxEventBytes >= 0 &&
        bytes > scope.maxEventBytes
      ) {
        throw new SqliteJsonlReadBudgetExceededError(
          `Trajectory runtime store is too large to export (${bytes} bytes; limit ${scope.maxEventBytes})`,
        );
      }
    }
  } finally {
    closeSync(fd);
  }
  return rows
    .toReversed()
    .slice(0, limit)
    .map((row) => ({ seq: row.seq, event: JSON.parse(readLogRecord(row)) as TrajectoryEvent }));
}
