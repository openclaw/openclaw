import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { MsgContext } from "./templating.js";

/** UTF-16 offsets in the channel's rendered sender text. */
export type CommandSourceRange = { start: number; end: number };
export type ChannelCommandSource = {
  text: string;
  /** Display bytes supplied by another actor, excluded from text-command interpretation. */
  ranges: CommandSourceRange[];
};

export function createChannelCommandSource(
  text: string,
  ranges: readonly CommandSourceRange[] = [],
): ChannelCommandSource {
  if (ranges.length === 0) {
    return { text, ranges: [] };
  }
  const ordered = ranges
    .filter(
      ({ start, end }) =>
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 0 &&
        end > start &&
        end <= text.length,
    )
    .map(({ start, end }) => ({ start, end }))
    .toSorted((a, b) => a.start - b.start || a.end - b.end);
  const merged: CommandSourceRange[] = [];
  for (const range of ordered) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push(range);
    }
  }
  return { text, ranges: merged };
}

export function sliceChannelCommandSource(
  source: ChannelCommandSource,
  start: number,
  end = source.text.length,
): ChannelCommandSource {
  return createChannelCommandSource(
    source.text.slice(start, end),
    source.ranges.flatMap((range) => {
      const from = Math.max(start, range.start);
      const to = Math.min(end, range.end);
      return from < to ? [{ start: from - start, end: to - start }] : [];
    }),
  );
}

export function trimChannelCommandSource(source: ChannelCommandSource): ChannelCommandSource {
  const start = source.text.length - source.text.trimStart().length;
  return sliceChannelCommandSource(source, start, source.text.trimEnd().length);
}

export function joinChannelCommandSources(
  parts: readonly (ChannelCommandSource | string)[],
  separator = "",
): ChannelCommandSource {
  let text = "";
  const ranges: CommandSourceRange[] = [];
  for (const [index, part] of parts.entries()) {
    if (index > 0) {
      text += separator;
    }
    if (typeof part === "string") {
      text += part;
    } else {
      const offset = text.length;
      ranges.push(
        ...part.ranges.map(({ start, end }) => ({ start: start + offset, end: end + offset })),
      );
      text += part.text;
    }
  }
  return { text, ranges };
}

/** Replace transport-native references before their identities are flattened into labels. */
export function replaceChannelCommandSource(
  source: ChannelCommandSource,
  pattern: RegExp,
  replace: (match: RegExpExecArray) => ChannelCommandSource | string,
): ChannelCommandSource {
  const parts: Array<ChannelCommandSource | string> = [];
  let cursor = 0;
  for (const match of source.text.matchAll(pattern)) {
    const replacement = replace(match);
    const inheritsRange =
      typeof replacement === "string" &&
      source.ranges.some(
        ({ start, end }) => start < match.index + match[0].length && end > match.index,
      );
    parts.push(
      sliceChannelCommandSource(source, cursor, match.index),
      inheritsRange
        ? createChannelCommandSource(replacement, [{ start: 0, end: replacement.length }])
        : replacement,
    );
    cursor = match.index + match[0].length;
  }
  parts.push(sliceChannelCommandSource(source, cursor));
  return joinChannelCommandSources(parts);
}

/** Keep offsets stable and do not join tokens on either side of an excluded label. */
export function projectChannelCommandText(source: ChannelCommandSource): string {
  let cursor = 0;
  let text = "";
  for (const { start, end } of source.ranges) {
    text += source.text.slice(cursor, start) + " ".repeat(end - start);
    cursor = end;
  }
  return text + source.text.slice(cursor);
}

export function readChannelCommandSource(
  ctx: Pick<MsgContext, "ChannelContext">,
): ChannelCommandSource | undefined {
  const source = ctx.ChannelContext?.chat?.commandSource;
  if (!isRecord(source) || typeof source.text !== "string" || !Array.isArray(source.ranges)) {
    return undefined;
  }
  if (
    !source.ranges.every(
      (range: unknown): range is CommandSourceRange =>
        isRecord(range) &&
        typeof range.start === "number" &&
        typeof range.end === "number" &&
        Number.isInteger(range.start) &&
        Number.isInteger(range.end),
    )
  ) {
    return undefined;
  }
  return replaceChannelCommandSource(
    createChannelCommandSource(source.text, source.ranges),
    /\r\n|\r/g,
    () => "\n",
  );
}
