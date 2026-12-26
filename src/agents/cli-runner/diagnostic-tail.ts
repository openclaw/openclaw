const TAIL_BYTES = 64 * 1024;

// Keep the last bytes in a ring. Only the final read needs a contiguous string.
export function createCliDiagnosticTail() {
  let ring: Buffer | undefined;
  let end = 0;
  let size = 0;
  let pending = "";

  return {
    append(chunk: string) {
      if (!chunk) {
        return;
      }
      // A plugin can split a UTF-16 surrogate pair across two callbacks.
      const text = pending + chunk.slice(-TAIL_BYTES - 1);
      const last = text.charCodeAt(text.length - 1);
      pending = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : "";
      const bytes = Buffer.from(pending ? text.slice(0, -1) : text).subarray(-TAIL_BYTES);
      ring ??= Buffer.allocUnsafe(TAIL_BYTES);
      const first = bytes.copy(ring, end);
      if (first < bytes.length) {
        bytes.copy(ring, 0, first);
      }
      end = (end + bytes.length) % TAIL_BYTES;
      size = Math.min(size + bytes.length, TAIL_BYTES);
    },
    text() {
      if (!ring) {
        return "";
      }
      const bytes =
        size < TAIL_BYTES
          ? ring.subarray(0, size)
          : Buffer.concat([ring.subarray(end), ring.subarray(0, end)]);
      // The oldest retained byte may be inside a UTF-8 sequence.
      let start = Math.max(0, size + Buffer.byteLength(pending) - TAIL_BYTES);
      while (start < size && (bytes[start]! & 0xc0) === 0x80) {
        start++;
      }
      return bytes.toString("utf8", start) + pending;
    },
  };
}
