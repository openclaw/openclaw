import { decodeUtf8Input } from "../../infra/utf8-input.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";

/** One request can wait for delivery. A second frame before the reader advances is a protocol error. */
export class SkillFrameReader {
  private buffer = Buffer.alloc(0);
  private used = 0;
  private ready: string | undefined;
  private waiting?: Deferred<string | null>;
  private ended = false;
  private error?: Error;

  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(chunk: Buffer) {
    if (this.error || this.ended) {
      return;
    }
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const size = this.used + end - start;
      if (size > this.limit) {
        throw new Error("Installed skill output frame exceeds its byte limit.");
      }
      if (size > this.buffer.length) {
        const next = Buffer.allocUnsafe(
          Math.min(this.limit, Math.max(1024, size, 2 * this.buffer.length)),
        );
        this.buffer.copy(next, 0, 0, this.used);
        this.buffer = next;
      }
      chunk.copy(this.buffer, this.used, start, end);
      this.used = size;
      if (newline === -1) {
        return;
      }
      if (this.ready !== undefined) {
        throw new Error("Installed skill emitted unconsumed frames.");
      }
      const record = this.buffer.subarray(0, size);
      if (!size || record.includes(13)) {
        throw new Error("Installed skill emitted an invalid LF-delimited frame.");
      }
      const frame = decodeUtf8Input(record, "Installed skill output");
      this.used = 0;
      if (this.waiting) {
        this.waiting.resolve(frame);
        this.waiting = undefined;
      } else {
        this.ready = frame;
      }
      start = newline + 1;
    }
  }

  async read(): Promise<string | null> {
    if (this.error) {
      throw this.error;
    }
    if (this.ready !== undefined) {
      const next = this.ready;
      this.ready = undefined;
      return next;
    }
    if (this.ended) {
      return null;
    }
    if (this.waiting) {
      throw new Error("An installed skill frame read is already pending.");
    }
    this.waiting = createDeferredCore<string | null>();
    return this.waiting.promise;
  }

  close() {
    this.ended = true;
    this.buffer = Buffer.alloc(0);
    if (this.used) {
      const error = new Error("Installed skill exited with an unterminated frame.");
      this.fail(error);
      throw error;
    }
    this.waiting?.resolve(null);
    this.waiting = undefined;
  }

  fail(error: Error) {
    this.error ??= error;
    // A plugin can retain the expired methods. Release the captured bytes and any queued record immediately.
    this.buffer = Buffer.alloc(0);
    this.used = 0;
    this.ready = undefined;
    this.waiting?.reject(this.error);
    this.waiting = undefined;
  }

  assertDrained() {
    if (this.error) {
      throw this.error;
    }
    if (!this.ended || this.ready !== undefined || this.used) {
      throw new Error("Installed skill has trailing output.");
    }
  }
}
