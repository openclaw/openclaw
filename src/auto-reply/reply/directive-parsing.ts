import {
  createChannelCommandSource,
  projectChannelCommandText,
  type ChannelCommandSource,
  type CommandSourceRange,
} from "../command-source.js";
export type DirectiveRemoval = (
  start: number,
  end: number,
  syntaxStart: number,
  syntaxEnd: number,
) => void;

/** Remove a recognized span without rewriting unrelated prompt bytes. */
export function removeDirectiveSpan(
  body: string,
  start: number,
  end: number,
  onRemove?: DirectiveRemoval,
): string {
  let removalStart = start;
  let removalEnd = end;
  const lineStart = body.lastIndexOf("\n", start - 1) + 1;
  const beforeOnLine = body.slice(lineStart, start);
  const lineEnding = /^[ \t]*(?:\r?\n|$)/.exec(body.slice(end));
  // A directive-only line owns its line ending, never the next line's indentation.
  // Inline directives own at most one separator; the remaining spacing is user text.
  if (/^[ \t]*$/.test(beforeOnLine) && lineEnding) {
    removalStart = lineStart;
    removalEnd += lineEnding[0].length;
  } else if (/[ \t]/.test(body.charAt(end))) {
    removalEnd += 1;
  } else if (
    (end === body.length || /[\r\n]/.test(body.charAt(end))) &&
    /\S/.test(beforeOnLine) &&
    /[ \t]/.test(body.charAt(start - 1))
  ) {
    removalStart -= 1;
  }
  const cleaned = body.slice(0, removalStart) + body.slice(removalEnd);
  if (!cleaned.trim()) {
    onRemove?.(0, body.length, start, end);
    return "";
  }
  onRemove?.(removalStart, removalEnd, start, end);
  return cleaned;
}

/** Only a colon commits an argument prefix; whitespace belongs to the next accepted token. */
export function skipDirectiveArgPrefix(raw: string): number {
  return /^\s*:/.exec(raw)?.[0].length ?? 0;
}

/** Stops at the token end; following whitespace is consumed only with another accepted token. */
export function takeDirectiveToken(
  raw: string,
  startIndex: number,
): { token: string | null; nextIndex: number } {
  const match = /\S+/.exec(raw.slice(startIndex));
  return match
    ? { token: match[0], nextIndex: startIndex + match.index + match[0].length }
    : { token: null, nextIndex: raw.length };
}

/** Replay accepted syntax spans through the same whitespace owner on rendered sender text. */
export function createCommandSourceCleanup(
  source: ChannelCommandSource,
  options?: { targetRange?: CommandSourceRange; includeLabels?: boolean },
) {
  const targetRange = options?.targetRange;
  const projected = options?.includeLabels ? source.text : projectChannelCommandText(source);
  const offsets = Array.from({ length: source.text.length }, (_, index) => index);
  if (targetRange) {
    offsets.splice(targetRange.start, targetRange.end - targetRange.start);
  }
  const removed = new Set<number>();
  const isProtected = (offset: number) =>
    source.ranges.some(({ start, end }) => start <= offset && offset < end);
  const visibleOffsets = () =>
    Array.from({ length: source.text.length }, (_, index) => index).filter(
      (index) => !removed.has(index),
    );
  return {
    text: targetRange
      ? projected.slice(0, targetRange.start) + projected.slice(targetRange.end)
      : projected,
    remove(this: void, start: number, end: number, syntaxStart = start, syntaxEnd = end) {
      const from = offsets[syntaxStart] ?? source.text.length;
      let to =
        syntaxEnd > syntaxStart ? (offsets[syntaxEnd - 1] ?? source.text.length - 1) + 1 : from;
      if (targetRange && from < targetRange.start && to >= targetRange.start) {
        to = Math.max(to, targetRange.end);
      }
      const visible = visibleOffsets();
      const visibleStart = visible.findIndex((offset) => offset >= from);
      const next = visible.findIndex((offset) => offset >= to);
      if (visibleStart >= 0) {
        removeDirectiveSpan(
          visible.map((offset) => source.text[offset]).join(""),
          visibleStart,
          next < 0 ? visible.length : next,
          (removalStart, removalEnd) => {
            for (const offset of visible.slice(removalStart, removalEnd)) {
              if (!isProtected(offset)) {
                removed.add(offset);
              }
            }
          },
        );
      }
      offsets.splice(start, end - start);
    },
    finishSource(): ChannelCommandSource {
      let text = "";
      const ranges: CommandSourceRange[] = [];
      for (const index of visibleOffsets()) {
        if (isProtected(index)) {
          ranges.push({ start: text.length, end: text.length + 1 });
        }
        text += source.text[index];
      }
      return createChannelCommandSource(text, ranges);
    },
    finish() {
      return this.finishSource().text;
    },
  };
}
