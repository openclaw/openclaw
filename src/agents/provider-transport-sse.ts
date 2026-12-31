import type { ModelFetchOptions } from "@openclaw/ai";

const SSE_SYNTHESIZE_JSON_MAX_BYTES = 16 * 1024 * 1024;

const SSE_NONOK_BODY_MAX_BYTES = 64 * 1024;

const SSE_SANITIZE_BUFFER_MAX_CHARS = 16 * 1024 * 1024;
const SSE_SANITIZE_BATCH_MAX_CHARS = 32 * 1024;
const SSE_EVENT_DELIMITER = /\r\n\r\n|\n\n|\r\r|\n\r\n|\n\r|\r\n\r/g;
const SSE_READABLE_DATA_FIELD = /(?:^|[\r\n])data:[^\S\r\n]*\S/u;

export function hasReadableSseData(block: string): boolean {
  return SSE_READABLE_DATA_FIELD.test(block);
}

export function findSseEventEnd(buffer: string, startIndex = 0): number {
  SSE_EVENT_DELIMITER.lastIndex = startIndex;
  return SSE_EVENT_DELIMITER.test(buffer) ? SSE_EVENT_DELIMITER.lastIndex : -1;
}

export async function cancelReaderBestEffort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
): Promise<void> {
  await reader.cancel(reason).catch(() => undefined);
}

function capNonOkResponseBodyLazily(response: Response, maxBytes: number): Response {
  const source = response.body;
  if (!source) {
    return response;
  }
  const reader = source.getReader();
  let total = 0;
  const capped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          controller.close();
          return;
        }
        const remaining = maxBytes - total;
        if (chunk.value.byteLength > remaining) {
          if (remaining > 0) {
            controller.enqueue(chunk.value.subarray(0, remaining));
          }
          total = maxBytes;
          controller.close();
          void cancelReaderBestEffort(reader);
          return;
        }
        total += chunk.value.byteLength;
        controller.enqueue(chunk.value);
      } catch (error) {
        controller.error(error);
        void cancelReaderBestEffort(reader, error);
      }
    },
    async cancel(reason) {
      await cancelReaderBestEffort(reader, reason);
    },
  });
  return new Response(capped, response);
}

export function prepareOpenAISdkSseResponse(
  response: Response,
  options: ModelFetchOptions & {
    sanitize: boolean;
    synthesizeJsonAsSse: boolean;
    onBufferedResponse?: () => void;
  },
): Response {
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.body) {
    return response;
  }
  if (!response.ok) {
    return options.sanitize
      ? capNonOkResponseBodyLazily(response, SSE_NONOK_BODY_MAX_BYTES)
      : response;
  }
  const synthesizeJson =
    options.sanitize && options.synthesizeJsonAsSse && isProviderJsonContentType(contentType);
  const isSse = /\btext\/event-stream\b/i.test(contentType);
  if (!synthesizeJson && !(isSse && (options.sanitize || options.onSseComment))) {
    return response;
  }

  const decoder = options.sanitize ? new TextDecoder() : undefined;
  const encoder = new TextEncoder();
  const reader = response.body.getReader();
  let buffer = "";
  let scanOffset = 0;
  let totalBytes = 0;
  let commentLine: boolean | undefined;
  let bomBytes = 0;
  let pendingLineFeed: boolean | undefined;

  const enqueueSanitized = (controller: ReadableStreamDefaultController<Uint8Array>): boolean => {
    let consumed = 0;
    let batch = "";
    if (pendingLineFeed !== undefined && buffer) {
      if (buffer[0] === "\n") {
        batch = pendingLineFeed ? "\n" : "";
        scanOffset = consumed = 1;
      }
      pendingLineFeed = undefined;
    }
    while (!batch || consumed < SSE_SANITIZE_BATCH_MAX_CHARS) {
      const end = findSseEventEnd(buffer, scanOffset);
      if (end === -1) {
        break;
      }
      if (batch && end > SSE_SANITIZE_BATCH_MAX_CHARS) {
        break;
      }
      const block = buffer.slice(consumed, end);
      scanOffset = consumed = end;
      const readable = hasReadableSseData(block);
      if (readable) {
        batch += block;
      }
      if (end === buffer.length && block.endsWith("\n\r")) {
        pendingLineFeed = readable;
      }
    }
    buffer = buffer.slice(consumed);
    if (batch) {
      scanOffset = 0;
      controller.enqueue(encoder.encode(batch));
      return true;
    }
    scanOffset = Math.max(0, buffer.length - 3);
    if (buffer.length > SSE_SANITIZE_BUFFER_MAX_CHARS) {
      throw new Error(
        `SSE response exceeded max buffer size (${SSE_SANITIZE_BUFFER_MAX_CHARS} chars) without event boundary`,
      );
    }
    return false;
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          if (!synthesizeJson && options.sanitize && enqueueSanitized(controller)) {
            return;
          }
          const chunk = await reader.read();
          if (chunk.done) {
            buffer += decoder?.decode() ?? "";
            if (synthesizeJson) {
              const json = buffer.trim();
              if (json) {
                const data = options.formatJsonSseData?.(json) ?? json;
                options.onBufferedResponse?.();
                const fields = data.replace(/\r\n|\r|\n/g, "\ndata: ");
                controller.enqueue(encoder.encode(`data: ${fields}\n\n`));
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            } else if (options.sanitize && hasReadableSseData(buffer)) {
              controller.enqueue(encoder.encode(buffer));
            }
            buffer = "";
            controller.close();
            return;
          }
          if (synthesizeJson) {
            totalBytes += chunk.value.byteLength;
            if (totalBytes > SSE_SYNTHESIZE_JSON_MAX_BYTES) {
              throw new Error(
                `Streaming JSON body exceeded ${SSE_SYNTHESIZE_JSON_MAX_BYTES} bytes while synthesizing SSE frames`,
              );
            }
          }
          if (isSse && options.onSseComment) {
            let carriageReturn = chunk.value.indexOf(13);
            let lineFeed = chunk.value.indexOf(10);
            for (let index = 0; index < chunk.value.length;) {
              const code = chunk.value[index];
              if (bomBytes < 3) {
                if (code === (bomBytes === 0 ? 0xef : bomBytes === 1 ? 0xbb : 0xbf)) {
                  bomBytes++;
                  index++;
                  continue;
                }
                if (bomBytes > 0) {
                  commentLine = false;
                }
                bomBytes = 3;
              }
              commentLine ??= code === 58;
              const end =
                carriageReturn < 0
                  ? lineFeed
                  : lineFeed < 0
                    ? carriageReturn
                    : Math.min(carriageReturn, lineFeed);
              if (end < 0) {
                break;
              }
              if (commentLine) {
                options.onSseComment();
              }
              commentLine = undefined;
              index = end + 1;
              if (end === carriageReturn) {
                carriageReturn = chunk.value.indexOf(13, index);
              }
              if (end === lineFeed) {
                lineFeed = chunk.value.indexOf(10, index);
              }
            }
          }
          if (!options.sanitize) {
            controller.enqueue(chunk.value);
            return;
          }
          buffer += decoder?.decode(chunk.value, { stream: true }) ?? "";
        }
      } catch (error) {
        void cancelReaderBestEffort(reader, error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await cancelReaderBestEffort(reader, reason);
    },
  });
  const prepared = new Response(body, response);
  if (synthesizeJson) {
    prepared.headers.set("content-type", "text/event-stream; charset=utf-8");
  }
  return prepared;
}

export function isProviderJsonContentType(contentType: string): boolean {
  return /\bapplication\/json\b/i.test(contentType) || /\+json\b/i.test(contentType);
}
