export type ByteStreamLimitOverflow = {
  size: number;
  maxBytes: number;
};

export type ReadByteStreamWithLimitOptions = {
  maxBytes: number;
  onOverflow?: (params: ByteStreamLimitOverflow) => Error;
};

function destroyReadableOnOverflow(stream: unknown, err: Error): void {
  const readable = stream as {
    destroy?: () => unknown;
    cancel?: (reason?: unknown) => unknown;
  };
  if (typeof readable.destroy === "function") {
    try {
      readable.destroy();
    } catch {}
    return;
  }
  if (typeof readable.cancel === "function") {
    try {
      void Promise.resolve(readable.cancel(err)).catch(() => undefined);
    } catch {}
  }
}

export async function readByteStreamWithLimit(
  stream: AsyncIterable<unknown>,
  opts: ReadByteStreamWithLimitOptions,
): Promise<Buffer> {
  const { maxBytes } = opts;
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes must be a non-negative finite number: ${maxBytes}`);
  }

  const onOverflow =
    opts.onOverflow ??
    ((params: ByteStreamLimitOverflow) =>
      new Error(`Content too large: ${params.size} bytes (limit: ${params.maxBytes} bytes)`));
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of stream) {
    let buffer: Buffer;
    if (Buffer.isBuffer(chunk)) {
      buffer = chunk;
    } else if (typeof chunk === "string") {
      buffer = Buffer.from(chunk);
    } else if (chunk instanceof ArrayBuffer) {
      buffer = Buffer.from(chunk);
    } else if (ArrayBuffer.isView(chunk)) {
      buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    } else {
      throw new TypeError(`Unsupported byte stream chunk: ${typeof chunk}`);
    }
    if (buffer.byteLength === 0) {
      continue;
    }
    const nextTotal = total + buffer.byteLength;
    if (nextTotal > maxBytes) {
      const err = onOverflow({ size: nextTotal, maxBytes });
      destroyReadableOnOverflow(stream, err);
      throw err;
    }
    chunks.push(buffer);
    total = nextTotal;
  }

  return Buffer.concat(chunks, total);
}
