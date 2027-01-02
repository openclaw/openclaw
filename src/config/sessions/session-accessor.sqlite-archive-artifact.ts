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

const MAX_REGISTERED_ARCHIVE_SESSION_ID_BYTES = 96;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu;

export function sqliteArchiveTemporaryPath(
  archivePath: string,
  suffix: "jsonl-stage" | "stage" | "tmp",
): string {
  const extension = `.${suffix}`;
  let stem = `.${randomUUID()}`;
  if (suffix === "stage") {
    stem = stem.padEnd(Buffer.byteLength(path.basename(archivePath)) - extension.length, "_");
  }
  return path.join(path.dirname(archivePath), stem + extension);
}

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
    const tempPath = sqliteArchiveTemporaryPath(archivePath, "tmp");
    try {
      writeDurableFileExclusive(tempPath, encoded.bytes);
      fs.renameSync(tempPath, archivePath);
      syncDirectoryBestEffortSync(params.archiveDirectory);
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

// creat(2) with O_EXCL is a kernel-atomic vacant-name claim and, unlike
// link(2), is not denied on hardlink-less filesystems. Returns true when this
// publisher now owns the (empty) destination name.
function claimArchiveNameExclusive(archivePath: string): boolean {
  try {
    fs.closeSync(fs.openSync(archivePath, "wx", 0o600));
    return true;
  } catch (error) {
    if (hasErrnoCode(error, "EEXIST")) {
      return false;
    }
    throw error;
  }
}

export function hashSessionArchiveBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// link(2) can be denied outright by the filesystem - Android's app sandbox,
// several FUSE and network mounts - unlike EEXIST, which means a concurrent
// publisher won the name. These refusals mean a hardlink publish can never
// succeed on that filesystem.
const HARDLINK_DENIED_ERRNOS = [
  "EACCES",
  "EPERM",
  "EXDEV",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
] as const;

function isHardlinkDenied(error: unknown): boolean {
  return HARDLINK_DENIED_ERRNOS.some((code) => hasErrnoCode(error, code));
}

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
    const existing = fs.readFileSync(archivePath);
    if (hashSessionArchiveBytes(existing) === params.sha256) {
      return archivePath;
    }
    // A zero-length file where a non-empty archive is expected is an
    // interrupted exclusive claim (a publisher crashed between claiming the
    // name and renaming its file over it), never a published archive:
    // encodeSessionArchiveContent only produces empty bytes for empty content,
    // and that case matches the hash above. Heal it instead of poisoning the
    // digest name forever with a collision error.
    if (existing.length > 0 || params.bytes.length === 0) {
      throw new Error(`SQLite transcript archive collision for ${params.archiveName}`);
    }
    fs.rmSync(archivePath, { force: true });
  }

  const tempPath = sqliteArchiveTemporaryPath(archivePath, "tmp");
  trackSqliteArchiveTemporaryFile(tempPath, true);
  writeDurableFileExclusive(tempPath, Buffer.from(params.bytes));
  try {
    fs.linkSync(tempPath, archivePath);
  } catch (error) {
    if (hasErrnoCode(error, "EEXIST")) {
      // A concurrent publisher won the name; keep their archive.
    } else if (isHardlinkDenied(error)) {
      // The filesystem refuses link(2) outright, so a hardlink publish can
      // never succeed there. Claim the vacant name with an exclusive create
      // (atomic, and unlike link(2) it works on hardlink-less filesystems),
      // then move the fully written, fsynced temporary file over that claim.
      // The rename is atomic and only ever replaces the empty file this
      // publisher just claimed - never a concurrent publisher's archive. An
      // occupied destination keeps theirs; the post-publish hash check below
      // still verifies whichever file remains.
      if (claimArchiveNameExclusive(archivePath)) {
        try {
          fs.renameSync(tempPath, archivePath);
        } catch (renameError) {
          fs.rmSync(archivePath, { force: true });
          throw renameError;
        }
      }
    } else {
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
