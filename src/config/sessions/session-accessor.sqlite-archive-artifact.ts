import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import {
  getPublishFileExclusiveFailureDetails,
  isHardlinkFallbackError,
  publishFileExclusive,
  syncDirectoryBestEffortSync,
} from "../../infra/directory-durability.js";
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
    try {
      using staged = stageArchive(archivePath, encoded.bytes);
      fs.renameSync(staged.sourcePath, archivePath);
      syncDirectoryBestEffortSync(params.archiveDirectory);
      if (readSessionArchiveContentSync(archivePath, expectedBytes) !== params.content) {
        fs.rmSync(archivePath, { force: true });
        throw new Error(`SQLite transcript archive verification failed for ${params.sessionId}`);
      }
      return archivePath;
    } catch (error) {
      if (hasErrnoCode(error, "EEXIST")) {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Could not create SQLite transcript archive for ${params.sessionId}`);
}

function removeArchiveStage(sourcePath: string, expected: fs.BigIntStats) {
  const inspect = () => fs.lstatSync(sourcePath, { bigint: true, throwIfNoEntry: false });
  const opaque = (stat: fs.BigIntStats) =>
    process.platform === "win32" && (stat.dev === 0n || stat.ino === 0n);
  const matches = (stat: fs.BigIntStats | undefined) => {
    if (!stat?.isFile()) {
      return false;
    }
    if (opaque(expected) || opaque(stat)) {
      throw new Error("Cannot verify SQLite archive staging file identity");
    }
    return stat.dev === expected.dev && stat.ino === expected.ino;
  };
  const current = inspect();
  if (current?.isFile() && opaque(current)) {
    // A Windows indexer can obscure path IDs while the hard link still owns both names.
    // Reject known differences, then pin the file and require exact IDs again at unlink.
    if (
      (current.dev !== 0n && current.dev !== expected.dev) ||
      (current.ino !== 0n && current.ino !== expected.ino)
    ) {
      return;
    }
    const fd = fs.openSync(sourcePath, "r");
    try {
      if (matches(fs.fstatSync(fd, { bigint: true })) && matches(inspect())) {
        fs.unlinkSync(sourcePath);
      }
    } finally {
      fs.closeSync(fd);
    }
  } else if (matches(current)) {
    fs.unlinkSync(sourcePath);
  }
}

function stageArchive(targetPath: string, bytes: Uint8Array) {
  const sourcePath = `${targetPath}.${randomUUID()}.tmp`;
  const fd = fs.openSync(sourcePath, "wx", 0o600);
  let identity: fs.BigIntStats | undefined;
  const cleanup = () => {
    try {
      if (identity) {
        removeArchiveStage(sourcePath, identity);
      }
    } finally {
      // A move can consume the stage. The parent must not delete a new occupant by name.
      trackSqliteArchiveTemporaryFile(sourcePath, false);
    }
  };
  try {
    try {
      // Only a successful exclusive open gives the parent a name it may clean up.
      trackSqliteArchiveTemporaryFile(sourcePath, true);
      identity = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return { sourcePath, targetPath, expectedSourceIdentity: identity, [Symbol.dispose]: cleanup };
}

export function hashSessionArchiveBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type EncodedArchive = {
  archiveDirectory: string;
  archiveName: string;
  bytes: Uint8Array;
  sha256: string;
};

function preparePublication(params: EncodedArchive) {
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
    return { archivePath };
  }
  return { archivePath, staged: stageArchive(archivePath, params.bytes) };
}

function publishLink(staged: ReturnType<typeof stageArchive>) {
  try {
    fs.linkSync(staged.sourcePath, staged.targetPath);
  } catch (error) {
    if (!hasErrnoCode(error, "EEXIST")) {
      throw error;
    }
  }
}

function verifyPublication(params: EncodedArchive, archivePath: string): string {
  syncDirectoryBestEffortSync(path.dirname(archivePath));
  if (hashSessionArchiveBytes(fs.readFileSync(archivePath)) !== params.sha256) {
    throw new Error(`SQLite transcript archive verification failed for ${params.archiveName}`);
  }
  return archivePath;
}

// Cold-storage publication can run inside a synchronous SQLite snapshot or transaction.
export function publishEncodedSessionTranscriptArchive(params: EncodedArchive): string {
  const { archivePath, staged } = preparePublication(params);
  if (!staged) {
    return archivePath;
  }
  {
    using temp = staged;
    publishLink(temp);
  }
  return verifyPublication(params, archivePath);
}

export async function publishRegisteredTranscriptArchive(params: EncodedArchive): Promise<string> {
  const { archivePath, staged } = preparePublication(params);
  if (!staged) {
    return archivePath;
  }
  {
    using temp = staged;
    try {
      publishLink(temp);
    } catch (error) {
      if (!isHardlinkFallbackError(error)) {
        throw error;
      }
      // Android app storage can deny links. A copy exposes partial bytes on a crash,
      // and plain rename overwrites an archive published by another worker.
      try {
        await publishFileExclusive({ ...temp, strategy: "rename-noreplace" });
      } catch (failure) {
        if (
          getPublishFileExclusiveFailureDetails(failure)?.targetCreated ||
          !(hasErrnoCode(failure, "EEXIST") || hasErrnoCode(failure, "already-exists"))
        ) {
          throw failure;
        }
      }
    }
  }
  return verifyPublication(params, archivePath);
}
