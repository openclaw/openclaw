import { StringDecoder } from "node:string_decoder";

function decodeUtf8Tail(buffer: Buffer): string {
  let start = 0;
  while (start < buffer.length && (buffer[start]! & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return new StringDecoder("utf8").write(buffer.subarray(start));
}

export function createBoundedUtf8Tail(maxBytes: number) {
  const storage = Buffer.allocUnsafe(Math.max(0, maxBytes));
  let totalBytes = 0;
  let writeOffset = 0;

  return {
    append(chunk: Buffer | string) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.length === 0 || maxBytes <= 0) {
        return;
      }
      if (buffer.length >= maxBytes) {
        buffer.copy(storage, 0, buffer.length - maxBytes);
        totalBytes = maxBytes;
        writeOffset = 0;
        return;
      }

      const copied = buffer.copy(storage, writeOffset);
      if (copied < buffer.length) {
        buffer.copy(storage, 0, copied);
      }
      writeOffset = (writeOffset + buffer.length) % maxBytes;
      totalBytes = Math.min(maxBytes, totalBytes + buffer.length);
    },
    text() {
      if (totalBytes === maxBytes && writeOffset !== 0) {
        return decodeUtf8Tail(
          Buffer.concat([storage.subarray(writeOffset), storage.subarray(0, writeOffset)]),
        );
      }
      return decodeUtf8Tail(storage.subarray(0, totalBytes));
    },
    clear() {
      totalBytes = 0;
      writeOffset = 0;
    },
  };
}
