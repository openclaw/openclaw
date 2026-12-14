import { BoundedBuffer } from "../../shared/bounded-buffer.js";

export function surrogateSafeTail(chunk: string, cap: number): string {
  const start = chunk.length - cap;
  const splitsPair =
    start > 0 && /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(chunk.slice(start - 1, start + 1));
  return chunk.slice(splitsPair ? start + 1 : start);
}

export class TerminalOutputRing extends BoundedBuffer<string> {
  constructor(cap: number) {
    super(cap, { mode: "drop-oldest", fit: surrogateSafeTail }, (chunk) => chunk.length);
  }

  snapshot(): string {
    return this.values.join("");
  }
}
