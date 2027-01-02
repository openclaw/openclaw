import { hash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  statSync,
  closeSync,
  openSync,
  readSync,
  fstatSync,
  rmSync,
} from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress } from "node:zlib";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { SqliteJsonlReadBudgetExceededError } from "../infra/sqlite-jsonl-budget-error.js";
import { deferSqlitePostCommitPublication } from "../infra/sqlite-post-commit.js";
import { fileLogRevision } from "../logging/logger-file-io.js";
import { fileLogTransport } from "../logging/logger-file-transport.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import type { OpenClawAgentDatabase } from "../state/openclaw-agent-db-contract.js";
import { readOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import { TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES } from "./paths.js";
import {
  readTrajectoryPayload,
  shouldStoreCompressedTrajectory,
  trajectoryCompressionOptions,
  MIN_COMPRESS_BYTES,
  MAX_COMPRESSED_TRAJECTORY_EVENT_BYTES,
} from "./runtime-payload.js";
import type {
  SerializedTrajectoryEvent,
  SqliteTrajectoryRuntimeReadScope,
  TrajectoryRuntimeWindowFacts,
} from "./runtime-store.contract.js";
import type { TrajectoryEvent } from "./types.js";

export const MIGRATION_SESSION_BATCH = 128;
const compress = promisify(brotliCompress);
export const trajectoryLogQueue = new KeyedAsyncQueue();

type Expired = TrajectoryRuntimeWindowFacts["expired"];

export type LogRecord = {
  seq: number;
  runId: string | null;
  at: number;
  observed: number;
  bytes: number;
  marker?: "session.started" | "session.ended";
  completedAtMs?: number;
  cursor?: number;
  escaped?: boolean;
  expired?: [number, number];
} & ({ compressed?: true | "br"; payload: string } | { compressed: "br"; payload: Buffer });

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

export function trajectoryLogFiles(database: string) {
  return listLogFiles(database, "committed");
}

export function trajectoryFilesForDeletion(database: string) {
  return listLogFiles(database, "deletion");
}

async function listLogFiles(database: string, purpose: "committed" | "deletion") {
  const directory = database + ".trajectories";
  try {
    if (purpose === "deletion" && !(await lstat(directory)).isDirectory()) {
      return [];
    }
    const pattern =
      purpose === "deletion" ? /^[a-f0-9]{64}\.log(?:\.tmp)?$/ : /^[a-f0-9]{64}\.log$/;
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && pattern.test(entry.name))
      .map((entry) => path.join(directory, entry.name));
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
}

export function encodeLogBrotli(bytes: Uint8Array) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString("latin1")
    .replaceAll("~", "~~")
    .replaceAll("\n", "~n")
    .replaceAll("\x1e", "~r");
}

export function decodeLogBrotli(record: LogRecord) {
  if (record.compressed === true) {
    return Buffer.from(record.payload, "base64");
  }
  const { payload } = record;
  const encoded = typeof payload === "string" ? Buffer.from(payload, "latin1") : payload;
  const escape = 0x7e;
  const firstEscape = encoded.indexOf(escape);
  if (firstEscape < 0) {
    return encoded;
  }
  const bytes = typeof payload === "string" ? encoded : Buffer.from(encoded);
  let start = 0;
  let written = 0;
  for (let at = firstEscape; at >= 0; at = bytes.indexOf(escape, start)) {
    bytes.copyWithin(written, start, at);
    written += at - start;
    const code = typeof payload === "string" ? payload.charCodeAt(at + 1) : payload[at + 1];
    if (code !== escape && code !== 0x6e && code !== 0x72) {
      throw new Error("Invalid compressed trajectory escape");
    }
    bytes[written++] = code === escape ? escape : code === 0x6e ? 10 : 30;
    start = at + 2;
  }
  bytes.copyWithin(written, start);
  return bytes.subarray(0, written + bytes.length - start);
}

function decodeRecord(line: string | Buffer, start = 0, end = line.length): LogRecord {
  const tab = line.indexOf("\t", start);
  const hasSeparator = tab >= start && tab < end;
  const metaEnd = hasSeparator ? tab : end - 1;
  const payloadStart = hasSeparator ? tab + 1 : start;
  const meta: Omit<LogRecord, "payload"> = JSON.parse(
    typeof line === "string"
      ? Buffer.from(line.slice(start, metaEnd), "latin1").toString()
      : line.toString("utf8", start, metaEnd),
  );
  if (typeof line !== "string") {
    if (meta.compressed === "br") {
      return { ...meta, compressed: "br", payload: line.subarray(payloadStart, end) };
    }
    return {
      ...meta,
      payload: line.toString(meta.compressed ? "latin1" : "utf8", payloadStart, end),
    };
  }
  const payload = line.slice(payloadStart, end);
  return {
    ...meta,
    payload: meta.compressed ? payload : Buffer.from(payload, "latin1").toString(),
  };
}

function decodeHeader(file: string, line: string) {
  const header: Omit<TrajectoryLog, "records"> = JSON.parse(line);
  if (path.basename(file) !== hash("sha256", header.sessionId) + ".log") {
    throw new Error("Incomplete or mismatched trajectory log");
  }
  return header;
}

export type TrajectoryLogRange = {
  sessionId: string;
  revision: string;
  start: number;
  end: number;
  expired?: { seq: [number, number]; start?: number; oldest: number };
};

function visible(row: LogRecord, expired: LogRecord["expired"]) {
  if (row.expired) {
    delete row.expired;
  }
  return !expired || row.seq < expired[0] || row.seq > expired[1];
}

export async function visitTrajectoryLog(
  file: string,
  visit:
    | "expired-header"
    | ((sessionId: string, record: LogRecord, range: TrajectoryLogRange) => void),
  listed?: TrajectoryLogRange,
) {
  try {
    await using handle = await open(file, "r");
    const info = await handle.stat({ bigint: true });
    const revision = fileLogRevision(info);
    const range = listed?.revision === revision ? listed : undefined;
    let position = range?.start ?? 0;
    let end = range?.end ?? Number(info.size);
    let expired = range?.expired;
    if (!range) {
      const tail = Buffer.allocUnsafe(Math.min(end, 64 * 1024));
      let offset = end;
      end = 0;
      const parts: Buffer[] = [];
      while (offset > 0) {
        const length = Math.min(offset, tail.length);
        offset -= length;
        const { bytesRead } = await handle.read(tail, 0, length, offset);
        if (bytesRead !== length) {
          throw new Error("Incomplete trajectory log");
        }
        let chunk = tail.subarray(0, length);
        if (!end) {
          const newline = chunk.lastIndexOf(10);
          if (newline < 0) {
            continue;
          }
          end = offset + newline + 1;
          chunk = chunk.subarray(0, newline);
        }
        const boundary = Math.max(chunk.lastIndexOf(10), chunk.lastIndexOf(30));
        if (boundary >= 0) {
          const first = chunk.subarray(boundary + 1);
          const last = parts.length ? Buffer.concat([first, ...parts.toReversed()]) : first;
          const seq = decodeRecord(last).expired;
          if (seq) {
            expired = { seq, oldest: Infinity };
          }
          break;
        }
        parts.push(Buffer.from(chunk));
      }
    }
    if (visit === "expired-header" && !expired) {
      return undefined;
    }
    if (!end) {
      throw new Error("Incomplete trajectory log");
    }
    let header: Omit<TrajectoryLog, "records"> | undefined = range && {
      sessionId: range.sessionId,
    };
    const carry: Buffer[] = [];
    for await (const data of handle.createReadStream({ start: position, end: end - 1 })) {
      const chunk: Buffer = data;
      let offset = 0;
      let newline = chunk.indexOf(10);
      let separator = chunk.indexOf(30);
      while (newline >= 0 || separator >= 0) {
        const newlineFirst = separator < 0 || (newline >= 0 && newline < separator);
        const boundary = newlineFirst ? newline : separator;
        if (newlineFirst) {
          newline = chunk.indexOf(10, boundary + 1);
        } else {
          separator = chunk.indexOf(30, boundary + 1);
        }

        let line = chunk;
        let lineStart = offset;
        let lineEnd = boundary;
        if (carry.length) {
          carry.push(chunk.subarray(offset, boundary));
          line = Buffer.concat(carry);
          carry.length = 0;
          lineStart = 0;
          lineEnd = line.length;
        }
        const start = position;
        position += lineEnd - lineStart + 1;
        if (visit === "expired-header") {
          return decodeHeader(file, line.toString("utf8", lineStart, lineEnd));
        }
        if (!header) {
          header = decodeHeader(file, line.toString("utf8", lineStart, lineEnd));
        } else {
          const row = decodeRecord(line, lineStart, lineEnd);
          if (visible(row, expired?.seq)) {
            visit(header.sessionId, row, {
              sessionId: header.sessionId,
              revision,
              start,
              end: position,
              expired,
            });
          } else if (expired && !range) {
            expired.start ??= start;
            expired.oldest = Math.min(expired.oldest, row.at);
          }
        }
        offset = boundary + 1;
      }
      if (offset < chunk.length) {
        carry.push(chunk.subarray(offset));
      }
    }
    if (!header || carry.length || position !== end) {
      throw new Error("Incomplete trajectory log");
    }
    return header;
  } catch (error) {
    return ignoreMissingPath(error);
  }
}

export type TrajectoryLogPrefix = {
  records: number;
  bytes: number;
  revision: string;
};

export async function readTrajectoryLog(
  file: string,
  onRecord?: (row: LogRecord, range: TrajectoryLogRange, index: number) => void,
): Promise<TrajectoryLog | undefined> {
  const records: LogRecord[] = [];
  const header = await visitTrajectoryLog(file, (_, row, range) => {
    onRecord?.(row, range, records.length);
    records.push(row);
  });
  return header && { ...header, records };
}

export function readLogRecord(record: LogRecord) {
  if (!record.compressed) {
    return record.escaped ? String(JSON.parse(record.payload)) : record.payload;
  }
  return readTrajectoryPayload({
    event_codec: "br",
    event_payload: decodeLogBrotli(record),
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
    encoded && shouldStoreCompressedTrajectory(rawBytes, encoded.byteLength) ? encoded : undefined;
  return {
    seq,
    runId: event.runId ?? null,
    at: Number.isFinite(at) ? at : observed,
    observed,
    marker:
      event.type === "session.started" || event.type === "session.ended" ? event.type : undefined,
    bytes: rawBytes + 1,
    compressed: compressed ? "br" : undefined,
    payload: compressed ? encodeLogBrotli(compressed) : event.line,
  };
}

function encodeRecords(records: LogRecord[], prefix: string, suffix: string) {
  const chunks: Buffer[] = [];
  for (const { payload, ...meta } of records) {
    const separator = chunks.length ? "\x1e" : prefix;
    chunks.push(Buffer.from(separator + JSON.stringify(meta) + "\t"));
    chunks.push(
      typeof payload === "string"
        ? Buffer.from(payload, meta.compressed ? "latin1" : "utf8")
        : payload,
    );
  }
  chunks.push(Buffer.from(suffix));
  return Buffer.concat(chunks);
}

export async function syncTrajectoryLog(file: string) {
  await using handle = await open(file, "r+");
  await handle.sync();
}

export async function readRollingSuffix(
  file: string,
  excess: number,
  expired: Expired,
  budget: number,
) {
  await using handle = await open(file, "r").catch(ignoreMissingPath);
  if (!handle) {
    return undefined;
  }
  const { size } = await handle.stat();
  const canCopy = !expired && size <= TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES;
  const length = canCopy ? size : Math.min(size, Math.max(64 * 1024, Math.floor(budget) + 1));
  const bytes = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(bytes, 0, length, 0);
  if (bytesRead !== length || (length === size && bytes.at(-1) !== 10)) {
    return undefined;
  }
  function recordEnd(start: number) {
    let end = start;
    while (end < length && bytes[end] !== 10 && bytes[end] !== 30) {
      end++;
    }
    return end;
  }
  const header = recordEnd(0);
  if (header === length) {
    return undefined;
  }
  decodeHeader(file, bytes.toString("utf8", 0, header));
  let start = header + 1;
  let removed = 0;
  let from: number | undefined;
  let dropped = expired?.bytes ?? 0;
  while (start < length) {
    const end = recordEnd(start);
    if (end === length) {
      return undefined;
    }
    const row = decodeRecord(bytes, start, end);
    from ??= row.seq;
    if (expired && row.seq >= expired.from && row.seq <= expired.through) {
      start = end + 1;
      continue;
    }
    dropped += end + 1 - start;
    start = end + 1;
    removed += row.bytes;
    if (removed >= excess) {
      if (expired && expired.from > row.seq) {
        return undefined;
      }
      return {
        replacement: canCopy
          ? { header: bytes.subarray(0, header + 1), suffix: bytes.subarray(start) }
          : undefined,
        removed,
        expired: { from, through: row.seq, bytes: dropped },
      };
    }
  }
  return undefined;
}

export async function completeTrajectoryLogRevision(file: string, tail: TrajectoryLogRange) {
  // A read can succeed after ignoring a partial batch, or hiding expired rows
  // behind the last committed marker. Both need a rewrite before another batch.
  if (tail.expired || process.platform === "win32") {
    return undefined;
  }
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o777n) !== 0o600n) {
    return undefined;
  }
  if (fileLogRevision(info) !== tail.revision) {
    throw new Error("Trajectory log changed before append");
  }
  return info.size === BigInt(tail.end) ? tail.revision : undefined;
}

export async function appendLogBatch(
  file: string,
  records: LogRecord[],
  assertCurrent: () => void,
  expired?: Expired,
  expectedRevision?: string,
) {
  if (expired) {
    records.at(-1)!.expired = [expired.from, expired.through];
  }
  const append = encodeRecords(records, "", "\n");
  try {
    await fileLogTransport.writeBatch({ file, append, assertCurrent, expectedRevision });
  } catch (error) {
    assertCurrent();
    await using handle = await open(file, "r");
    const { size } = await handle.stat();
    if (size < append.length) {
      throw error;
    }
    const tail = Buffer.allocUnsafe(append.length);
    const { bytesRead } = await handle.read(tail, 0, tail.length, size - tail.length);
    if (bytesRead !== tail.length || !tail.equals(append)) {
      throw error;
    }
  }
}

function* encodeLog({ records, ...header }: TrajectoryLog, first = 0) {
  const start = first === 0 ? JSON.stringify(header) : "";
  if (!records.length) {
    yield Buffer.from(start + "\n");
    return;
  }
  const prefix = first === 0 ? start + "\x1e" : "";
  for (let offset = first; offset < records.length; offset += 32) {
    yield encodeRecords(
      records.slice(offset, offset + 32),
      offset === first ? prefix : "\x1e",
      offset + 32 >= records.length ? "\n" : "",
    );
  }
}

export function compactedTrajectoryLogBytes(log: TrajectoryLog) {
  let bytes = 0;
  for (const block of encodeLog(log)) {
    bytes += block.byteLength;
  }
  return bytes;
}

export function publishTrajectoryLog(
  file: string,
  log: TrajectoryLog,
  assertCurrent: () => void,
  retained?: { header: Buffer; suffix: Buffer } | TrajectoryLogPrefix,
) {
  if (!retained || "records" in retained) {
    return fileLogTransport.writeBatch({
      file,
      replace: encodeLog(log),
      assertCurrent,
      prefix: retained && {
        bytes: retained.bytes,
        revision: retained.revision,
        suffix: encodeLog(log, retained.records),
      },
    });
  }
  const { header, suffix } = retained;
  const next = encodeRecords(log.records, "", "\n");
  const block = new Uint8Array(new SharedArrayBuffer(header.length + suffix.length + next.length));
  block.set(header);
  block.set(suffix, header.length);
  block.set(next, header.length + suffix.length);
  return fileLogTransport.writeBatch({ file, replace: [block], assertCurrent });
}

export function deferTrajectoryLogRemoval(database: OpenClawAgentDatabase, sessionId: string) {
  if (isPostgresSqlConnection(database.db)) {
    return;
  }
  const { canonicalPath } = readOpenClawAgentDatabaseIdentity(database);
  const file = trajectoryLogPath(canonicalPath, sessionId);
  if (
    statSync(file, { throwIfNoEntry: false }) ||
    statSync(file + ".tmp", { throwIfNoEntry: false })
  ) {
    accessSync(path.dirname(file), constants.W_OK | constants.X_OK);
  }
  deferSqlitePostCommitPublication(database.db, () =>
    removeTrajectoryLog(canonicalPath, sessionId),
  );
}

export function removeTrajectoryLog(database: string, sessionId: string) {
  const file = trajectoryLogPath(database, sessionId);
  rmSync(file, { force: true });
  rmSync(file + ".tmp", { force: true });
}

export function readTrajectoryLogSync(database: string, sessionId: string) {
  const file = trajectoryLogPath(database, sessionId);
  try {
    const fd = openSync(file, "r");
    try {
      const log: TrajectoryLog = { sessionId, records: [] };
      log.records = Array.from(reverseRecords(fd, file, log)).toReversed();
      return log;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return ignoreMissingPath(error);
  }
}

export function copyTrajectoryLogForRepair(database: string, source: TrajectoryLog) {
  const file = trajectoryLogPath(database, source.sessionId);
  const records = source.records.map(({ cursor: _cursor, ...row }) => row);
  fileLogTransport.installSync(file, encodeLog({ sessionId: source.sessionId, records }));
}

function* reverseRecords(fd: number, file: string, log?: TrajectoryLog) {
  let position = fstatSync(fd).size;
  let committed = false;
  let lastRecord = true;
  let expired: LogRecord["expired"];
  let carry = "";
  const buffer = Buffer.allocUnsafe(Math.min(position, 64 * 1024));
  while (position > 0) {
    const length = Math.min(position, buffer.length);
    position -= length;
    if (readSync(fd, buffer, 0, length, position) !== length) {
      throw new Error("Trajectory log changed while reading");
    }
    let data = buffer.toString("latin1", 0, length);
    if (!committed) {
      const last = data.lastIndexOf("\n");
      if (last < 0) {
        continue;
      }
      data = data.slice(0, last);
      committed = true;
    }
    const lines = (data + carry).replaceAll("\n", "\x1e").split("\x1e");
    for (let i = lines.length - 1; i > 0; i--) {
      const row = decodeRecord(lines[i]!);
      if (lastRecord) {
        expired = row.expired;
        lastRecord = false;
      }
      if (visible(row, expired)) {
        yield row;
      }
    }
    carry = lines[0]!;
  }
  if (!committed) {
    throw new Error("Incomplete trajectory log");
  }
  const header = decodeHeader(file, Buffer.from(carry, "latin1").toString());
  if (log) {
    log.importedDigest = header.importedDigest;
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
  const file = trajectoryLogPath(database, scope.sessionId);
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    return ignoreMissingPath(error);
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
    for (const row of reverseRecords(fd, file)) {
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
    .map((row): { seq: number; event: TrajectoryEvent } => ({
      seq: row.seq,
      event: JSON.parse(readLogRecord(row)),
    }));
}
