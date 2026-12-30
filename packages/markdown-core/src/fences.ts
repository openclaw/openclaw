export type FenceSpan = {
  start: number;
  end: number;
  openLine: string;
  marker: string;
  indent: string;
};

type OpenFence = Pick<FenceSpan, "marker" | "indent" | "openLine"> & {
  markerChar: string;
  markerLen: number;
};

export type FenceScanState = {
  atLineStart?: boolean;
  open?: OpenFence;
  pendingLine?: { text: string; open?: OpenFence };
};

const LF_FENCE_LINE_RE = /(?:^|\n)( {0,3})(`{3,}|~{3,})([^\r\n\u2028\u2029]*)\r?(?=\n|$)/g;
const SINGLE_LINE_FENCE_RE = new RegExp(LF_FENCE_LINE_RE, "gy");
const PARTIAL_MARKER_LINE_RE = /^ {0,3}(?:(?:`+|~+)[ \t]*\r?)?$/u;

function canOpenFence(marker: string, trailing: string): boolean {
  return marker.charAt(0) !== "`" || !trailing.includes("`");
}

export function isMarkdownFenceOpener(line: string): boolean {
  const match = line.matchAll(SINGLE_LINE_FENCE_RE).next().value;
  const marker = match?.[2];
  const trailing = match?.[3];
  return marker !== undefined && trailing !== undefined && canOpenFence(marker, trailing);
}

export function startsCompleteFence(text: string): boolean {
  let opener = "";
  let laterExample: { start: number; marker: string } | undefined;
  for (const match of text.matchAll(LF_FENCE_LINE_RE)) {
    const marker = match[2];
    const trailing = match[3];
    if (!marker || trailing === undefined) {
      continue;
    }
    if (!opener) {
      if (match.index !== 0 || match[0].startsWith("\n") || !canOpenFence(marker, trailing)) {
        return false;
      }
      opener = marker;
    } else if (marker.startsWith(opener)) {
      if (!trailing.trim()) {
        return (
          !laterExample ||
          !marker.startsWith(laterExample.marker) ||
          !text.slice(laterExample.start, match.index).trim()
        );
      }
      if (canOpenFence(marker, trailing) && /\r?\n[ \t]*$/.test(text.slice(0, match.index))) {
        laterExample = { start: match.index + match[0].length, marker };
      }
    }
  }
  return false;
}

export function scanFenceSpans(
  buffer: string,
  state?: FenceScanState,
): { spans: FenceSpan[]; state: FenceScanState } {
  const spans: FenceSpan[] = [];
  const pending = state?.pendingLine;
  const linePrefix = pending?.text ?? "";
  const scanText = linePrefix ? `${linePrefix}${buffer}` : buffer;
  const startsAtLineStart = linePrefix.length > 0 || (state?.atLineStart ?? true);
  const toBufferOffset = (index: number) => Math.max(0, index - linePrefix.length);
  let open = pending ? pending.open : state?.open;
  let openStart = 0;
  const lastLineStart = scanText.lastIndexOf("\n") + 1;
  let openBeforeLastLine = open;
  let openedOnLastLine = false;

  const pattern = lastLineStart > 0 ? LF_FENCE_LINE_RE : SINGLE_LINE_FENCE_RE;
  for (const match of scanText.matchAll(pattern)) {
    const [, indent, marker, trailing] = match;
    if (indent === undefined || marker === undefined || trailing === undefined) {
      continue;
    }
    const start = match.index + (match[0].startsWith("\n") ? 1 : 0);
    if (start === 0 && !startsAtLineStart) {
      continue;
    }
    const markerChar = marker.charAt(0);
    const markerLen = marker.length;
    if (!open) {
      if (!canOpenFence(marker, trailing)) {
        continue;
      }
      openStart = start;
      openedOnLastLine = start === lastLineStart;
      open = {
        markerChar,
        markerLen,
        openLine: `${indent}${marker}${trailing}`,
        marker,
        indent,
      };
    } else if (
      open.markerChar === markerChar &&
      markerLen >= open.markerLen &&
      /^[ \t]*$/.test(trailing)
    ) {
      spans.push({
        start: toBufferOffset(openStart),
        end: toBufferOffset(match.index + match[0].length),
        openLine: open.openLine,
        marker: open.marker,
        indent: open.indent,
      });
      open = undefined;
    }
    if (start < lastLineStart) {
      openBeforeLastLine = open;
    }
  }

  if (open) {
    spans.push({
      start: toBufferOffset(openStart),
      end: buffer.length,
      openLine: open.openLine,
      marker: open.marker,
      indent: open.indent,
    });
  }

  const atLineStart = buffer.length === 0 ? (state?.atLineStart ?? true) : buffer.endsWith("\n");
  const lastLine = scanText.slice(lastLineStart);
  const pendingLine =
    (lastLineStart > 0 || startsAtLineStart) &&
    lastLine.length > 0 &&
    (openedOnLastLine || PARTIAL_MARKER_LINE_RE.test(lastLine))
      ? { text: lastLine, ...(openBeforeLastLine ? { open: openBeforeLastLine } : {}) }
      : undefined;
  const nextState: FenceScanState = {
    atLineStart,
    ...(pendingLine ? { pendingLine } : {}),
    ...(open ? { open } : {}),
  };
  return { spans, state: nextState };
}

export function parseFenceSpans(buffer: string): FenceSpan[] {
  return scanFenceSpans(buffer).spans;
}

export function findFenceSpanAt<T extends Pick<FenceSpan, "start" | "end">>(
  spans: readonly T[],
  index: number,
): T | undefined {
  let low = 0;
  let high = spans.length - 1;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const span = spans[mid];
    if (!span) {
      break;
    }
    if (index <= span.start) {
      high = mid - 1;
      continue;
    }
    if (index >= span.end) {
      low = mid + 1;
      continue;
    }
    return span;
  }

  return undefined;
}

export function isSafeFenceBreak(
  spans: readonly Pick<FenceSpan, "start" | "end">[],
  index: number,
): boolean {
  return !findFenceSpanAt(spans, index);
}
