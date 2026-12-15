// Archive artifact bytes and publication; no session lifecycle or database orchestration.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { syncDirectoryBestEffortSync } from "../../infra/directory-durability.js";
import { hasErrnoCode } from "../../infra/errno.js";
import {
  encodeSessionArchiveContent,
  readSessionArchiveContentSync,
  SESSION_ARCHIVE_ZSTD_SUFFIX,
} from "./archive-compression.js";
import {
  formatSessionArchiveTimestamp,
  isSessionArchiveArtifactName,
  type SessionArchiveReason,
} from "./artifacts.js";
import { SQLITE_COLD_PREPARATION_CHILD } from "./session-accessor.sqlite-archive-types.js";

export const MAX_MATERIALIZED_ARCHIVE_BATCH_BYTES = 256 * 1024 * 1024;

// Leave room under the 255-byte component limit for timestamps, generations,
// compression suffixes, and staging UUIDs. Raising this can break publication.
const MAX_REGISTERED_ARCHIVE_SESSION_ID_BYTES = 96;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu;

/** The parent retains temporary-file custody if native termination skips finally blocks. */
export function trackSqliteArchiveTemporaryFile(filePath: string, retained: boolean): void {
  const message = { type: "archive-temporary-file", filePath, retained };
  if (workerData?.type === "sqlite-transcript-archive-v2") {
    parentPort?.postMessage(message, []);
  } else if (process.argv[2] === SQLITE_COLD_PREPARATION_CHILD) {
    process.send?.(message);
  }
}

function fitsLiteralArchiveId(sessionId: string): boolean {
  return Buffer.byteLength(sessionId, "utf8") <= MAX_REGISTERED_ARCHIVE_SESSION_ID_BYTES;
}

function isPortableArchiveComponent(component: string): boolean {
  return (
    !/[<>:"|?*]/u.test(component) &&
    !containsAsciiControlCharacter(component) &&
    !WINDOWS_DEVICE_NAME.test(component)
  );
}

export function resolveSqliteTranscriptArchivePath(params: {
  archiveDirectory: string;
  generation?: string;
  identityOwner: "filename" | "registry";
  reason: SessionArchiveReason;
  sessionId: string;
  nowMs?: number;
}): string {
  const { sessionId, identityOwner } = params;
  const archiveDirectory = path.resolve(params.archiveDirectory);
  const generationSuffix = params.generation ? `.${params.generation}` : "";
  const suffix = `.jsonl.${params.reason}.${formatSessionArchiveTimestamp(params.nowMs)}${generationSuffix}`;
  const pathFor = (component: string) => {
    const archivePath = path.resolve(archiveDirectory, component + suffix);
    if (
      path.dirname(archivePath) !== archiveDirectory ||
      (identityOwner === "registry" && path.basename(archivePath).includes("\\"))
    ) {
      throw new Error(`Cannot archive SQLite transcript outside ${archiveDirectory}`);
    }
    return archivePath;
  };
  if (identityOwner === "filename") {
    return pathFor(sessionId);
  }

  // The released writer hashed long IDs before resolving paths. Only short IDs
  // can name a directory or normalize to a basename such as "./fixture" -> "fixture".
  if (fitsLiteralArchiveId(sessionId)) {
    const literal = /[/\\]/u.test(sessionId) ? pathFor(sessionId) : undefined;
    const component = literal ? path.basename(literal, suffix) : sessionId;
    if (isPortableArchiveComponent(component)) {
      return literal ?? pathFor(component);
    }
  }
  return pathFor(`session-${createHash("sha256").update(sessionId).digest("hex")}`);
}

export function resolveRegisteredSqliteTranscriptArchiveName(params: {
  archiveDirectory: string;
  createdAt: number;
  encoding: "identity" | "zstd";
  generation: string;
  pendingName?: string;
  reason: SessionArchiveReason;
  sessionId: string;
}): string {
  const { pendingName, sessionId } = params;
  const nameFor = (identityOwner: "registry" | "filename", id: string) =>
    path.basename(
      resolveSqliteTranscriptArchivePath({
        archiveDirectory: params.archiveDirectory,
        generation: params.generation,
        identityOwner,
        reason: params.reason,
        sessionId: id,
        nowMs: params.createdAt,
      }),
    ) + (params.encoding === "zstd" ? SESSION_ARCHIVE_ZSTD_SUFFIX : "");
  // A released writer could link a file before recording publication. An exact
  // usable basename must reach digest verification instead of a second file.
  if (
    pendingName !== undefined &&
    fitsLiteralArchiveId(sessionId) &&
    !sessionId.includes("\0") &&
    (process.platform !== "win32" || isPortableArchiveComponent(pendingName))
  ) {
    // A drive-relative ID was resolved on the original archive drive. Keep
    // its relative part anchored here even when a backup moved to another drive.
    const root = path.parse(sessionId).root;
    const literal =
      root && !path.isAbsolute(sessionId)
        ? `.${path.sep}${sessionId.slice(root.length)}`
        : sessionId;
    if (pendingName === nameFor("filename", literal)) {
      return pendingName;
    }
  }
  return nameFor("registry", sessionId);
}

function findMatchingSqliteTranscriptArchive(
  params: Parameters<typeof writeTranscriptArchive>[0],
  expectedBytes: number,
): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(params.archiveDirectory);
  } catch {
    return null;
  }
  const prefix = `${params.sessionId}.jsonl.deleted.`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !isSessionArchiveArtifactName(entry)) {
      continue;
    }
    const archivePath = path.join(params.archiveDirectory, entry);
    const compressed = entry.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX);
    try {
      const stat = fs.statSync(archivePath);
      if (!stat.isFile()) {
        continue;
      }
      if (!compressed && stat.size !== expectedBytes) {
        continue;
      }
      if (readSessionArchiveContentSync(archivePath, expectedBytes) === params.content) {
        return archivePath;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/** Writes or reuses a transcript archive and returns its durable path. */
export function writeTranscriptArchive(params: {
  archiveDirectory: string;
  content: string;
  sessionId: string;
}): string {
  fs.mkdirSync(params.archiveDirectory, { recursive: true });
  const expectedBytes = Buffer.byteLength(params.content, "utf8");
  const existing = findMatchingSqliteTranscriptArchive(params, expectedBytes);
  if (existing) {
    return existing;
  }
  // Publication verification has the original byte count, so even highly
  // compressed transcripts retain bounded readback without losing compression.
  const encoded = encodeSessionArchiveContent(params.content);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const archivePath = `${resolveSqliteTranscriptArchivePath({
      archiveDirectory: params.archiveDirectory,
      identityOwner: "filename",
      reason: "deleted",
      sessionId: params.sessionId,
      nowMs: Date.now() + attempt,
    })}${encoded.suffix}`;
    if (fs.existsSync(archivePath)) {
      continue;
    }
    const tempPath = `${archivePath}.${randomUUID()}.tmp`;
    try {
      writeDurableFileExclusive(tempPath, encoded.bytes);
      fs.renameSync(tempPath, archivePath);
      syncDirectoryBestEffortSync(params.archiveDirectory);
      // Full readback is bounded by the same single-generation content held by
      // this Worker (Node string limits cap both); a partial
      // or corrupt archive must fail here, before any rows are reclaimed.
      if (readSessionArchiveContentSync(archivePath, expectedBytes) !== params.content) {
        fs.rmSync(archivePath, { force: true });
        throw new Error(`SQLite transcript archive verification failed for ${params.sessionId}`);
      }
      return archivePath;
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      if (hasErrnoCode(error, "EEXIST")) {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Could not create SQLite transcript archive for ${params.sessionId}`);
}

// Windows rejects fsync on read-only handles, so keep the exclusive writable
// descriptor open through both the write and durability boundary.
function writeDurableFileExclusive(filePath: string, content: Buffer): void {
  const fd = fs.openSync(filePath, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    fs.rmSync(filePath, { force: true });
    throw error;
  }
}

export function hashSessionArchiveBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Publishes one exact canonical archive without directory scans or replacement. */
export function publishEncodedSessionTranscriptArchive(params: {
  archiveDirectory: string;
  archiveName: string;
  bytes: Uint8Array;
  sha256: string;
}): string {
  const archiveDirectory = path.resolve(params.archiveDirectory);
  const archivePath = path.resolve(archiveDirectory, params.archiveName);
  if (
    path.dirname(archivePath) !== archiveDirectory ||
    path.basename(archivePath) !== params.archiveName
  ) {
    throw new Error(`Cannot publish SQLite transcript archive outside ${archiveDirectory}`);
  }
  fs.mkdirSync(archiveDirectory, { recursive: true, mode: 0o700 });
  if (fs.existsSync(archivePath)) {
    if (hashSessionArchiveBytes(fs.readFileSync(archivePath)) !== params.sha256) {
      throw new Error(`SQLite transcript archive collision for ${params.archiveName}`);
    }
    return archivePath;
  }

  const tempPath = `${archivePath}.${randomUUID()}.tmp`;
  trackSqliteArchiveTemporaryFile(tempPath, true);
  writeDurableFileExclusive(tempPath, Buffer.from(params.bytes));
  try {
    fs.linkSync(tempPath, archivePath);
  } catch (error) {
    if (!hasErrnoCode(error, "EEXIST")) {
      throw error;
    }
  } finally {
    fs.rmSync(tempPath, { force: true });
    trackSqliteArchiveTemporaryFile(tempPath, false);
  }
  syncDirectoryBestEffortSync(archiveDirectory);
  if (hashSessionArchiveBytes(fs.readFileSync(archivePath)) !== params.sha256) {
    throw new Error(`SQLite transcript archive verification failed for ${params.archiveName}`);
  }
  return archivePath;
}
