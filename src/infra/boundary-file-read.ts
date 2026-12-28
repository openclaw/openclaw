import fs from "node:fs";
import {
  matchRootFileOpenFailure as matchRootFileOpenFailureFsSafe,
  readFileDescriptorBounded as readFileDescriptorBoundedFsSafe,
  readFileDescriptorBoundedSync as readFileDescriptorBoundedSyncFsSafe,
  type RootFileOpenFailure,
} from "@openclaw/fs-safe/advanced";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { readByteStreamWithLimit } from "@openclaw/media-core/read-byte-stream-with-limit";

export {
  canUseRootFileOpen,
  matchRootFileOpenFailure,
  openRootFile,
  openRootFileSync,
  type RootFileOpenFailure,
  type RootFileOpenResult,
} from "@openclaw/fs-safe/advanced";

const MISSING_PATH_ERROR_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

function readFailureErrorCode(error: unknown): string | undefined {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && code ? code : undefined;
}

export function isRootFileMissingFailure(failure: RootFileOpenFailure): boolean {
  return (
    failure.reason === "path" &&
    MISSING_PATH_ERROR_CODES.has(readFailureErrorCode(failure.error) ?? "")
  );
}

export function describeRootFileOpenFailure(params: {
  failure: RootFileOpenFailure;
  subject: string;
  boundaryLabel: string;
  filePath: string;
}): string {
  const unreadable = (code?: string) =>
    `${params.subject} could not be read${code ? ` (${code})` : ""}: ${params.filePath}`;
  return matchRootFileOpenFailureFsSafe(params.failure, {
    path: (failure) => {
      const code = readFailureErrorCode(failure.error);
      return isRootFileMissingFailure(failure)
        ? `${params.subject} not found: ${params.filePath}`
        : unreadable(code);
    },
    validation: () =>
      `${params.subject} escapes ${params.boundaryLabel} or fails alias checks: ${params.filePath}`,
    fallback: (failure) => unreadable(readFailureErrorCode(failure.error)),
  });
}

function preserveOpenClawOverflowError(error: unknown, maxBytes: number): never {
  if (error instanceof FsSafeError && error.code === "too-large") {
    throw new RangeError(`File exceeds ${maxBytes} bytes`, { cause: error });
  }
  throw error;
}

async function* readDescriptorChunks(fd: number, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const bytesRead = await new Promise<number>((resolve, reject) => {
      fs.read(fd, chunk, 0, chunk.length, null, (error, count) =>
        error ? reject(error) : resolve(count),
      );
    });
    signal.throwIfAborted();
    if (bytesRead === 0) {
      return;
    }
    yield chunk.subarray(0, bytesRead);
  }
}

export async function readFileDescriptorBounded(
  fd: number,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal) {
    return await readByteStreamWithLimit(readDescriptorChunks(fd, signal), {
      maxBytes,
      onOverflow: () => new RangeError(`File exceeds ${maxBytes} bytes`),
    });
  }
  try {
    return await readFileDescriptorBoundedFsSafe(fd, maxBytes);
  } catch (error) {
    return preserveOpenClawOverflowError(error, maxBytes);
  }
}

export function readFileDescriptorBoundedSync(fd: number, maxBytes: number): Buffer {
  try {
    return readFileDescriptorBoundedSyncFsSafe(fd, maxBytes);
  } catch (error) {
    return preserveOpenClawOverflowError(error, maxBytes);
  }
}
