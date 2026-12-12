import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

const EMPTY_OUTPUT = { order: 0, text: Buffer.alloc(0) };

type PendingOutputChunk = {
  order: number;
  text: Buffer;
};

// UTF-16 bytes own their storage without round-tripping each append back to a
// string. A head offset makes eviction independent of the retained log's size.
export class ProcessOutput {
  private chunks: PendingOutputChunk[] = [];
  private head = 0;
  private offset = 0;
  private finished: string | undefined;
  length = 0;
  dropped = false;

  append(chunk: PendingOutputChunk, cap: number, originalLength: number) {
    this.dropped ||= this.length + originalLength > cap;
    // A pre-trimmed chunk replaces the old window even if a surrogate-safe
    // boundary shortened its retained suffix by one additional code unit.
    if (originalLength > cap) {
      this.chunks = [];
      this.head = 0;
      this.offset = 0;
      this.length = 0;
    }
    if (chunk.text.length === 0) {
      return;
    }
    this.chunks.push(chunk);
    this.length += chunk.text.length / 2;
    let remove = Math.max(0, this.length - cap);
    while (remove > 0) {
      // Positive retained length guarantees an entry at the live head.
      const first = this.chunks[this.head]!.text;
      const count = Math.min(remove, first.length / 2 - this.offset);
      const last = first.readUInt16LE((this.offset + count - 1) * 2);
      this.offset += count;
      this.length -= count;
      remove -= count;
      if (this.offset * 2 === first.length) {
        this.chunks[this.head++] = EMPTY_OUTPUT;
        this.offset = 0;
      }
      // Also handle a pair split across producer callbacks.
      if (remove === 0 && this.length > 0 && last >= 0xd800 && last <= 0xdbff) {
        const next = this.chunks[this.head]!.text.readUInt16LE(this.offset * 2);
        if (next >= 0xdc00 && next <= 0xdfff) {
          remove = 1;
        }
      }
    }
    if (this.head > 0 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  text(max = this.length): string {
    if (this.finished !== undefined) {
      return tail(this.finished, max);
    }
    let remaining = Math.min(max + 1, this.length);
    const parts: Buffer[] = [];
    for (let index = this.chunks.length - 1; index >= this.head && remaining > 0; index--) {
      const chunk = this.chunks[index]!.text;
      const start = Math.max(
        index === this.head ? this.offset * 2 : 0,
        chunk.length - remaining * 2,
      );
      parts.push(chunk.subarray(start));
      remaining -= (chunk.length - start) / 2;
    }
    // Include the preceding code unit so a tail cut can recognize a surrogate
    // pair even when its halves arrived in separate callbacks.
    const text = Buffer.concat(parts.toReversed()).toString("utf16le");
    return sliceUtf16Safe(text, Math.max(0, text.length - max));
  }

  freeze() {
    this.finished = this.text();
    this.chunks = [];
    this.head = 0;
    this.offset = 0;
  }

  entries(): PendingOutputChunk[] {
    const entries = this.chunks.slice(this.head);
    const first = entries[0];
    if (first && this.offset > 0) {
      entries[0] = { ...first, text: first.text.subarray(this.offset * 2) };
    }
    return entries;
  }
}

/** Returns the last `max` characters of text without adding ellipses. */
export function tail(text: string, max = 2000) {
  if (text.length <= max) {
    return text;
  }
  return Buffer.from(sliceUtf16Safe(text, text.length - max), "utf16le").toString("utf16le");
}

export type PendingStreams = { stdout: ProcessOutput; stderr: ProcessOutput };

export type PollOutput = { output: string; outputDropped: boolean; partialStdout?: true };

export function freezePendingOutput(
  pending: PendingStreams,
  captureStdout: boolean,
  outputDropped = pending.stdout.dropped || pending.stderr.dropped,
): PollOutput {
  return {
    output: renderPendingOutput(pending),
    outputDropped,
    ...(captureStdout && !outputDropped && /\S/.test(pending.stdout.text())
      ? { partialStdout: true }
      : {}),
  };
}

export function renderPendingOutput(pending: PendingStreams): string {
  return Buffer.concat(
    [...pending.stdout.entries(), ...pending.stderr.entries()]
      .toSorted((a, b) => a.order - b.order)
      .map((chunk) => chunk.text),
  ).toString("utf16le");
}

/** Finish unread output through the same per-stream windows used by uninterrupted polls. */
export function finishPendingReplay(
  staged: PendingStreams,
  final: PendingStreams,
  cap: number,
  captureStdout: boolean,
) {
  for (const stream of ["stdout", "stderr"] as const) {
    if (final[stream].dropped) {
      // The final stream evicted some of its own bytes: none of its older bytes can survive.
      staged[stream] = final[stream];
    } else {
      for (const chunk of final[stream].entries()) {
        staged[stream].append(chunk, cap, chunk.text.length / 2);
      }
    }
  }
  return freezePendingOutput(staged, captureStdout);
}
