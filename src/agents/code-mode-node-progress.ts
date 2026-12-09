import type { CodeModeOutputSource } from "./code-mode-json.js";

// One task owns this bounded prefix. The host reads it only after Worker termination.
// Alternate headers publish complete entries even if termination interrupts an append.
const HEADER_BYTES = 88;
export class CodeModeNodeProgress {
  readonly buffer: SharedArrayBuffer;
  private readonly state: Int32Array;
  private readonly headers: DataView;
  private readonly bytes: Buffer;
  private readonly tail: Buffer;

  constructor(buffer: SharedArrayBuffer | number) {
    this.buffer =
      typeof buffer === "number"
        ? new SharedArrayBuffer(HEADER_BYTES + buffer + Math.floor(buffer / 2))
        : buffer;
    this.state = new Int32Array(this.buffer, 0, 2);
    this.headers = new DataView(this.buffer);
    if (typeof buffer === "number") {
      this.headers.setFloat64(80, buffer);
    }
    const prefixBytes = this.headers.getFloat64(80);
    this.bytes = Buffer.from(this.buffer, HEADER_BYTES, prefixBytes);
    this.tail = Buffer.from(this.buffer, HEADER_BYTES + prefixBytes);
  }

  get deadline(): number {
    return this.headers.getFloat64(72);
  }

  set deadline(value: number) {
    this.headers.setFloat64(72, value);
  }

  get networkContentObserved(): boolean {
    return Atomics.load(this.state, 1) === 1;
  }

  observeNetworkContent(): void {
    Atomics.store(this.state, 1, 1);
  }

  append(json: string): number {
    const active = Atomics.load(this.state, 0);
    const [count, originalBytes, length] = this.header(active);
    const part = (count === 0 ? "[" : ",") + json;
    const encoded = Buffer.from(part);
    const written = originalBytes === length ? this.bytes.write(part, length) : 0;
    const ring = this.tail.length;
    for (
      let index = Math.max(0, encoded.length - ring);
      index < encoded.length && ring > 0;
      index++
    ) {
      this.tail[(originalBytes + index) % ring] = encoded[index]!;
    }
    const next = 8 + (1 - active) * 32;
    this.headers.setFloat64(next, count + 1);
    this.headers.setFloat64(next + 8, originalBytes + encoded.length);
    this.headers.setFloat64(next + 16, length + written);
    Atomics.store(this.state, 0, 1 - active);
    return count + 1;
  }

  resetOutput(): void {
    const next = 1 - Atomics.load(this.state, 0);
    for (let field = 0; field < 3; field++) {
      this.headers.setFloat64(8 + next * 32 + field * 8, 0);
    }
    Atomics.store(this.state, 0, next);
  }

  output(): CodeModeOutputSource {
    const [count, originalBytes, length] = this.header(Atomics.load(this.state, 0));
    const json = count === 0 ? "[]" : this.bytes.toString("utf8", 0, length);
    return {
      count,
      source:
        count === 0 || originalBytes + 1 <= this.bytes.length
          ? { kind: "complete", json: count === 0 ? json : json + "]" }
          : {
              kind: "prefix",
              json,
              tail: this.readTail(originalBytes),
              originalBytes: originalBytes + 1,
            },
    };
  }

  private readTail(originalBytes: number): string {
    const ring = this.tail.length;
    const kept = Math.min(originalBytes, ring - 1);
    const bytes = Buffer.alloc(kept + 1, "]");
    for (let index = 0; index < kept; index++) {
      bytes[index] = this.tail[(originalBytes - kept + index) % ring]!;
    }
    let start = 0;
    while (start < kept && (bytes[start]! & 0xc0) === 0x80) {
      start++;
    }
    return bytes.toString("utf8", start);
  }

  private header(index: number) {
    const offset = 8 + index * 32;
    return [
      this.headers.getFloat64(offset),
      this.headers.getFloat64(offset + 8),
      this.headers.getFloat64(offset + 16),
    ] as const;
  }
}
