import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, createZstdDecompress } from "node:zlib";
import { decodeUtf8Chunks } from "./utf8-input.js";

type ArchiveLineTransform = (line: string, owner: string) => { changed: boolean; content: string };

const ARCHIVE_STREAM_INPUT_CHUNK_SIZE = 1024 * 1024;

function* archiveInputChunks(bytes: Buffer): Generator<Buffer> {
  for (let offset = 0; offset < bytes.length; offset += ARCHIVE_STREAM_INPUT_CHUNK_SIZE) {
    yield bytes.subarray(offset, Math.min(offset + ARCHIVE_STREAM_INPUT_CHUNK_SIZE, bytes.length));
  }
}

type ArchiveTransformOptions = {
  bytes: Buffer;
  encoding: "identity" | "zstd";
  owner: string;
  signal?: AbortSignal;
  transformLine: ArchiveLineTransform;
};

async function* transformArchiveLines(
  chunks: AsyncIterable<Buffer>,
  params: ArchiveTransformOptions,
): AsyncGenerator<{ content: string; terminated: boolean; changed: boolean }> {
  let pending = "";
  let lineNumber = 0;
  let nulSuffix = false;
  const emitLine = (line: string, terminated: boolean) => {
    lineNumber += 1;
    if (!line) {
      throw new Error(`${params.owner} contains a blank JSONL record at line ${lineNumber}`);
    }
    params.signal?.throwIfAborted();
    const transformed = params.transformLine(line, `${params.owner}:${lineNumber}`);
    return {
      content: transformed.content,
      terminated,
      changed: transformed.changed,
    };
  };
  const acceptDecoded = (decoded: string): string => {
    if (nulSuffix) {
      if (/[^\0]/u.test(decoded)) {
        throw new Error(`${params.owner} contains non-NUL data after its terminal NUL suffix`);
      }
      return "";
    }
    const nul = decoded.indexOf("\0");
    if (nul === -1) {
      return decoded;
    }
    if (/[^\0]/u.test(decoded.slice(nul))) {
      throw new Error(`${params.owner} contains non-NUL data after its terminal NUL suffix`);
    }
    nulSuffix = true;
    return decoded.slice(0, nul);
  };

  for await (const decoded of decodeUtf8Chunks(chunks, params.owner)) {
    params.signal?.throwIfAborted();
    const text = acceptDecoded(decoded);
    let start = 0;
    for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
      yield emitLine(pending + text.slice(start, newline), true);
      pending = "";
      start = newline + 1;
    }
    pending += text.slice(start);
  }
  params.signal?.throwIfAborted();
  if (pending) {
    yield emitLine(pending, false);
  }
  if (nulSuffix) {
    if (lineNumber === 0) {
      throw new Error(`${params.owner} contains no JSONL records before its terminal NUL suffix`);
    }
    yield { content: "", terminated: false, changed: true };
  }
}

export async function transformArchiveBytesIncrementally(
  params: ArchiveTransformOptions,
): Promise<{ changed: boolean; bytes: Buffer }> {
  const decoder = () => (params.encoding === "zstd" ? createZstdDecompress() : new PassThrough());
  let changed = false;
  await pipeline(
    archiveInputChunks(params.bytes),
    decoder(),
    async (source: AsyncIterable<Buffer>) => {
      for await (const part of transformArchiveLines(source, params)) {
        changed ||= part.changed;
      }
    },
  );
  if (!changed) {
    return { changed: false, bytes: params.bytes };
  }

  const chunks: Buffer[] = [];
  await pipeline(
    archiveInputChunks(params.bytes),
    decoder(),
    async function* (source: AsyncIterable<Buffer>) {
      for await (const part of transformArchiveLines(source, params)) {
        yield Buffer.from(part.terminated ? `${part.content}\n` : part.content, "utf8");
      }
    },
    params.encoding === "zstd" ? createZstdCompress() : new PassThrough(),
    async (encoded: AsyncIterable<Buffer>) => {
      for await (const chunk of encoded) {
        params.signal?.throwIfAborted();
        chunks.push(Buffer.from(chunk));
      }
    },
  );
  params.signal?.throwIfAborted();
  return { changed: true, bytes: Buffer.concat(chunks) };
}
