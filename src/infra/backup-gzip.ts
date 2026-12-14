import { availableParallelism } from "node:os";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { exclusiveBytes } from "./backup-gzip-bytes.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { WorkerTaskPool } from "./worker-task-pool.js";

const compressOnLibuv = promisify(gzip);

const BLOCK_BYTES = 4 * 1024 * 1024;
const LIBUV_CONCURRENCY = 4;
const MAX_WORKERS = 8;
const RESERVED_CORES = 2;

function resolveGzipConcurrency(): number {
  const cores = availableParallelism();
  return Math.max(
    Math.min(LIBUV_CONCURRENCY, cores),
    Math.min(MAX_WORKERS, cores - RESERVED_CORES),
  );
}

function createWorkerCompressor(workers: number) {
  const pool = new WorkerTaskPool<Uint8Array<ArrayBuffer>, Uint8Array>({
    workerUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.backupGzip),
    maxWorkers: workers,
  });
  return {
    compress: async (block: Buffer) => {
      const member = await pool.run(exclusiveBytes(block), {
        inputBytes: block.length,
        transferList: (input) => [input.buffer],
      });
      return Buffer.from(member.buffer, member.byteOffset, member.byteLength);
    },
    close: () => pool.close(),
  };
}

export async function* gzipInParallel(
  source: AsyncIterable<Buffer>,
  concurrency = resolveGzipConcurrency(),
): AsyncGenerator<Buffer> {
  const workers = concurrency > LIBUV_CONCURRENCY ? createWorkerCompressor(concurrency) : undefined;
  const compress = workers?.compress ?? compressOnLibuv;
  const pending: Array<Promise<Buffer>> = [];
  let parts: Buffer[] = [];
  let size = 0;
  let submitted = false;
  const submit = () => {
    const member = compress(Buffer.concat(parts, size));
    member.catch(() => undefined);
    pending.push(member);
    submitted = true;
    parts = [];
    size = 0;
  };
  try {
    for await (const chunk of source) {
      for (let offset = 0; offset < chunk.length;) {
        const part = chunk.subarray(offset, offset + BLOCK_BYTES - size);
        parts.push(part);
        size += part.length;
        offset += part.length;
        if (size === BLOCK_BYTES) {
          submit();
          if (pending.length >= concurrency) {
            yield await pending.shift()!;
          }
        }
      }
    }
    if (size > 0 || !submitted) {
      submit();
    }
    while (pending.length > 0) {
      yield await pending.shift()!;
    }
  } finally {
    await Promise.allSettled(pending);
    await workers?.close();
  }
}
