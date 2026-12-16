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
  mkdirSync,
  writeFileSync,
  linkSync,
  rmSync,
} from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress } from "node:zlib";
import { hasErrnoCode } from "../infra/errno.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { SqliteJsonlReadBudgetExceededError } from "../infra/sqlite-jsonl-budget-error.js";
import { deferSqlitePostCommitPublication } from "../infra/sqlite-post-commit.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import type { OpenClawAgentDatabase } from "../state/openclaw-agent-db-contract.js";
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
  completedAtMs?: number;
  cursor?: number;
  compressed?: true | "br";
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
  const bytes = record.payload.replace(/~.?/g, (code) => {
    switch (code) {
      case "~~":
        return "~";
      case "~n":
        return "\n";
      case "~r":
        return "\x1e";
      default:
        throw new Error("Invalid compressed trajectory escape");
    }
  });
  return Buffer.from(bytes, "latin1");
}

function decodeRecord(line: string): LogRecord {
  const separator = line.indexOf("\t");
  const meta: Omit<LogRecord, "payload"> = JSON.parse(
    Buffer.from(line.slice(0, separator), "latin1").toString(),
  );
  const payload = line.slice(separator + 1);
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
};

export async function visitTrajectoryLog(
  file: string,
  visit: (sessionId: string, record: LogRecord, range: TrajectoryLogRange) => void,
  listed?: TrajectoryLogRange,
) {
  try {
    await using handle = await open(file, "r");
    const info = await handle.stat({ bigint: true });
    const revision = [info.dev, info.ino, info.size, info.mtimeNs].join(":");
    const range = listed?.revision === revision ? listed : undefined;
    let position = range?.start ?? 0;
    let end = range?.end ?? Number(info.size);
    if (!range) {
      const tail = Buffer.allocUnsafe(Math.min(end, 64 * 1024));
      while (end > 0) {
        const length = Math.min(end, tail.length);
        end -= length;
        const { bytesRead } = await handle.read(tail, 0, length, end);
        const newline = tail.subarray(0, bytesRead).lastIndexOf(10);
        if (newline >= 0) {
          end += newline + 1;
          break;
        }
      }
    }
    if (!end) {
      throw new Error("Incomplete trajectory log");
    }
    let header: Omit<TrajectoryLog, "records"> | undefined = range && {
      sessionId: range.sessionId,
    };
    let carry = "";
    for await (const chunk of handle.createReadStream({
      start: position,
      end: end - 1,
      encoding: "latin1",
    })) {
      const lines = (carry + String(chunk)).replaceAll("\n", "\x1e").split("\x1e");
      carry = lines.pop()!;
      for (const line of lines) {
        const start = position;
        position += line.length + 1;
        if (!header) {
          header = decodeHeader(file, Buffer.from(line, "latin1").toString());
        } else {
          visit(header.sessionId, decodeRecord(line), {
            sessionId: header.sessionId,
            revision,
            start,
            end: position,
          });
        }
      }
    }
    if (!header || carry || position !== end) {
      throw new Error("Incomplete trajectory log");
    }
    return header;
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

export async function readTrajectoryLog(file: string): Promise<TrajectoryLog | undefined> {
  const records: LogRecord[] = [];
  const header = await visitTrajectoryLog(file, (_, row) => records.push(row));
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
    chunks.push(Buffer.from(payload, meta.compressed ? "latin1" : "utf8"));
  }
  chunks.push(Buffer.from(suffix));
  return Buffer.concat(chunks);
}

export async function appendLogBatch(
  file: string,
  records: LogRecord[],
  assertCurrent: () => void,
) {
  const data = encodeRecords(records, "", "\n");
  const handle = await open(file, "r+");
  try {
    const { size } = await handle.stat();
    assertCurrent();
    try {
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
  yield Buffer.from(JSON.stringify(header));
  for (let offset = 0; offset < records.length; offset += 32) {
    yield encodeRecords(records.slice(offset, offset + 32), "\x1e", "");
  }
  yield Buffer.from("\n");
}

export async function publishTrajectoryLog(
  file: string,
  log: TrajectoryLog,
  assertCurrent: () => void,
) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + ".tmp";
  await rm(temp, { force: true });
  try {
    {
      await using handle = await open(temp, "wx", 0o600);
      await handle.writeFile(encodeLog(log));
      await handle.sync();
    }
    assertCurrent();
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export function deferTrajectoryLogRemoval(database: OpenClawAgentDatabase, sessionId: string) {
  if (isPostgresSqlConnection(database.db)) {
    return;
  }
  const file = trajectoryLogPath(database.path, sessionId);
  if (
    statSync(file, { throwIfNoEntry: false }) ||
    statSync(file + ".tmp", { throwIfNoEntry: false })
  ) {
    accessSync(path.dirname(file), constants.W_OK | constants.X_OK);
  }
  deferSqlitePostCommitPublication(database.db, () =>
    removeTrajectoryLog(database.path, sessionId),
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
  const temp = file + ".tmp";
  rmSync(temp, { force: true });
  try {
    writeFileSync(temp, Buffer.concat(Array.from(text)), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    linkSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function* reverseRecords(fd: number, file: string, log?: TrajectoryLog) {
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
        yield decodeRecord(buffer.toString("latin1", i + 1, end));
      } else if (buffer[i] === 10) {
        committed = true;
      }
      end = i;
    }
    carry = committed ? buffer.subarray(0, end) : Buffer.alloc(0);
  }
  if (!committed) {
    throw new Error("Incomplete trajectory log");
  }
  const header = decodeHeader(file, carry.toString("utf8"));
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
