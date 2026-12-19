export function createClosedChunkStream(chunks: readonly Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

type StreamingResponseFixture = {
  response: Response;
  getReadCount: () => number;
  wasCanceled: () => boolean;
};

export function createStreamingResponse(params: {
  status?: number;
  chunkCount: number;
  chunkSize: number;
  chunk?: Uint8Array;
  byte?: number;
  text?: string;
  headers?: HeadersInit;
}): StreamingResponseFixture {
  let reads = 0;
  let canceled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (reads >= params.chunkCount) {
        controller.close();
        return;
      }
      reads += 1;
      const chunk =
        params.chunk ??
        (params.text !== undefined
          ? encoder.encode(params.text.repeat(params.chunkSize))
          : new Uint8Array(params.chunkSize).fill(params.byte ?? 120));
      controller.enqueue(chunk);
    },
    cancel() {
      canceled = true;
    },
  });
  return {
    response: new Response(stream, { status: params.status ?? 200, headers: params.headers }),
    getReadCount: () => reads,
    wasCanceled: () => canceled,
  };
}

export function cancelTrackedTextResponse(
  text: string,
  init?: ResponseInit,
): {
  response: Response;
  wasCanceled: () => boolean;
} {
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
    },
    cancel() {
      canceled = true;
    },
  });
  return {
    response: new Response(stream, init),
    wasCanceled: () => canceled,
  };
}
