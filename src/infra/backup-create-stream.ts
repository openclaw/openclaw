import fsSync, { createWriteStream, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { createAbortError, isAbortError } from "./abort-signal.js";
import { gzipInParallel } from "./backup-gzip.js";
import type { ReportBackupProgress } from "./backup-progress.js";

const getBackupArchiveIdleTimeoutMs = () =>
  resolveTimeoutMs("infra.backup-archive-idle", 5 * 60_000);

export function appendBackupManifest(payload: AsyncIterable<Buffer>, createManifest: () => Buffer) {
  async function* sealed() {
    let tail: Buffer = Buffer.alloc(0);
    for await (const chunk of payload) {
      const length = Math.max(0, tail.length - Math.max(0, 1024 - chunk.length));
      if (length) {
        yield tail.subarray(0, length);
      }
      tail = length < tail.length ? Buffer.concat([tail.subarray(length), chunk]) : chunk;
    }
    if (tail.length > 1024) {
      yield tail.subarray(0, -1024);
    }
    yield createManifest();
  }
  return Readable.from(gzipInParallel(sealed()), { objectMode: false });
}

type BackupArchiveProgress = {
  bytes?: number;
  entryPath?: string;
  phase: "entry" | "output" | "raw" | "traversal";
};

export type BackupArchiveCleanupReceipt = {
  archivePath: string;
  identity?: BigIntStats;
};

export type PreparedBackupArchive = BackupArchiveCleanupReceipt & {
  identity: BigIntStats;
};

export function removePreparedBackupArchive(prepared: PreparedBackupArchive): boolean {
  let currentIdentity: BigIntStats;
  try {
    currentIdentity = fsSync.lstatSync(prepared.archivePath, { bigint: true });
  } catch {
    return false;
  }
  if (!currentIdentity.isFile() || !sameFileIdentity(prepared.identity, currentIdentity)) {
    return false;
  }
  try {
    fsSync.unlinkSync(prepared.archivePath);
    return true;
  } catch {
    return false;
  }
}

export async function writeArchiveStreamToFile(params: {
  archivePath: string;
  createArchiveStream: (
    reportProgress: (progress?: BackupArchiveProgress) => void,
    signal: AbortSignal,
  ) => NodeJS.ReadableStream;
  onPartialArchive: (receipt: BackupArchiveCleanupReceipt) => void;
  onProgress?: ReportBackupProgress;
}): Promise<PreparedBackupArchive> {
  const controller = new AbortController();
  const signal = resolveCommandProcessSignal(controller.signal)!;
  signal.throwIfAborted();
  let opened = false;
  let openedIdentity: BigIntStats | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimeoutError: Error | undefined;
  let lastEntryPath: string | undefined;
  let lastProgress: BackupArchiveProgress | undefined;
  const bytes = { output: 0, raw: 0 };
  let settled = false;
  const describeProgress = () => {
    const entrySuffix = lastEntryPath
      ? `, entry=${JSON.stringify(sliceUtf16Safe(lastEntryPath, -512))}`
      : "";
    return `phase=${lastProgress?.phase ?? "starting"}${entrySuffix}, rawBytes=${bytes.raw}, outputBytes=${bytes.output}`;
  };
  const reportProgress = (progress?: BackupArchiveProgress) => {
    if (settled) {
      return;
    }
    if (progress) {
      lastProgress = progress;
      if (progress.entryPath) {
        lastEntryPath = progress.entryPath;
      }
      if (progress.bytes) {
        const phase =
          progress.phase === "output" ? "output" : progress.phase === "raw" ? "raw" : undefined;
        if (phase) {
          bytes[phase] += progress.bytes;
          params.onProgress?.({
            stage: "archive-write",
            phase: "progress",
            bytes: bytes.raw,
            outputBytes: bytes.output,
          });
        }
      }
    }
    idleTimer =
      idleTimer?.refresh() ??
      setTimeout(() => {
        idleTimeoutError = new Error(
          `Backup archive write stalled: no progress observed for ${getBackupArchiveIdleTimeoutMs()}ms (${describeProgress()})`,
        );
        controller.abort(idleTimeoutError);
      }, getBackupArchiveIdleTimeoutMs());
  };
  const progress = new Transform({
    transform(chunk, _encoding, callback) {
      reportProgress({ phase: "output", bytes: chunk.length });
      callback(null, chunk);
    },
  });

  const archiveWriteStream = createWriteStream(params.archivePath, {
    flags: "wx",
    flush: true,
    mode: 0o600,
  });
  archiveWriteStream.once("open", (fileDescriptor) => {
    opened = true;
    try {
      openedIdentity = fsSync.fstatSync(fileDescriptor, { bigint: true });
    } catch (error) {
      archiveWriteStream.destroy(error as Error);
    }
  });
  try {
    params.onProgress?.({ stage: "archive-write", phase: "start" });
    const archiveStream = params.createArchiveStream(reportProgress, signal);
    const pipelinePromise = pipeline(archiveStream, progress, archiveWriteStream, {
      signal,
    });
    reportProgress();
    await pipelinePromise;
    const currentIdentity = await fs.lstat(params.archivePath, { bigint: true });
    if (
      !openedIdentity?.isFile() ||
      !currentIdentity.isFile() ||
      !sameFileIdentity(openedIdentity, currentIdentity)
    ) {
      throw new Error(`Backup archive path changed while writing: ${params.archivePath}`);
    }
    signal.throwIfAborted();
    params.onProgress?.({
      stage: "archive-write",
      phase: "done",
      bytes: bytes.raw,
      outputBytes: bytes.output,
    });
    return { archivePath: params.archivePath, identity: currentIdentity };
  } catch (err) {
    let failure = idleTimeoutError ?? err;
    if (!idleTimeoutError && signal.aborted && err instanceof Error && isAbortError(err)) {
      const abortError = createAbortError(`${err.message} (${describeProgress()})`, { cause: err });
      if ("code" in err && (typeof err.code === "string" || typeof err.code === "number")) {
        Object.assign(abortError, { code: err.code });
      }
      failure = abortError;
    }
    archiveWriteStream.destroy();
    await finished(archiveWriteStream, { cleanup: true }).catch(() => undefined);
    if (!opened) {
      throw failure;
    }
    let cleanupReceipt: BackupArchiveCleanupReceipt | undefined = {
      archivePath: params.archivePath,
    };
    if (openedIdentity) {
      cleanupReceipt.identity = openedIdentity;
    } else {
      try {
        const currentIdentity = fsSync.lstatSync(params.archivePath, { bigint: true });
        if (currentIdentity.isFile()) {
          cleanupReceipt.identity = currentIdentity;
        }
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code === "ENOENT") {
          cleanupReceipt = undefined;
        }
      }
    }
    if (
      cleanupReceipt &&
      (!cleanupReceipt.identity ||
        !removePreparedBackupArchive(cleanupReceipt as PreparedBackupArchive))
    ) {
      params.onPartialArchive(cleanupReceipt);
    }
    throw failure;
  } finally {
    settled = true;
    clearTimeout(idleTimer);
  }
}
