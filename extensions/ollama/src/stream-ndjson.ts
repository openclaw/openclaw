import { parseOllamaNdjsonRecord } from "./stream-ndjson-record.js";
import type { OllamaChatResponse } from "./stream-ndjson-types.js";

export type { OllamaChatResponse } from "./stream-ndjson-types.js";

const OLLAMA_NDJSON_RECORD_MAX_BYTES = 16 * 1024 * 1024;

export async function* readOllamaNdjsonLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: {
    decoder?: TextDecoder;
    read?: () => Promise<ReadableStreamReadResult<Uint8Array>>;
  } = {},
): AsyncGenerator<string> {
  const decoder = options.decoder ?? new TextDecoder("utf-8", { fatal: true });
  const read = options.read ?? (() => reader.read());
  let buffer = "";
  let pendingRecordBytes = 0;
  try {
    while (true) {
      const { done, value } = await read();
      if (done) {
        break;
      }
      let offset = 0;
      while (offset < value.byteLength) {
        const newlineIndex = value.indexOf(0x0a, offset);
        const segmentEnd = newlineIndex === -1 ? value.byteLength : newlineIndex;
        pendingRecordBytes += segmentEnd - offset;
        if (pendingRecordBytes > OLLAMA_NDJSON_RECORD_MAX_BYTES) {
          throw new Error(`Ollama NDJSON record exceeds ${OLLAMA_NDJSON_RECORD_MAX_BYTES} bytes`);
        }
        if (newlineIndex === -1) {
          break;
        }
        pendingRecordBytes = 0;
        offset = newlineIndex + 1;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        yield trimmed;
      }
    }

    if (decoder.fatal) {
      buffer += decoder.decode();
    }
    if (buffer.trim()) {
      yield buffer.trim();
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function* parseNdjsonStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  requestHeaders: HeadersInit = {},
): AsyncGenerator<OllamaChatResponse> {
  for await (const line of readOllamaNdjsonLines(reader)) {
    yield parseOllamaNdjsonRecord(line, requestHeaders);
  }
}
