import { scanFenceSpans, type FenceScanState, type FenceSpan } from "./fences.js";

export type InlineCodeState = {
  open: boolean;
  ticks: number;
  pendingRun?: { length: number; open: boolean; ticks: number };
  escaped?: boolean;
  beforePendingFence?: Pick<InlineCodeState, "open" | "ticks" | "escaped">;
};

export function createInlineCodeState(): InlineCodeState {
  return { open: false, ticks: 0 };
}

type CodeSpan = Pick<FenceSpan, "start" | "end">;

export function buildCodeSpanIndex(
  buffer: string,
  inlineState?: InlineCodeState,
  fenceState?: FenceScanState,
) {
  const carried = fenceState?.pendingLine;
  const text = carried ? carried.text + buffer : buffer;
  const offset = carried?.text.length ?? 0;
  const { spans: fenceSpans, state: nextFenceState } = scanFenceSpans(
    text,
    carried ? { atLineStart: true, open: carried.open } : fenceState,
  );
  const initialState =
    (carried ? (inlineState?.beforePendingFence ?? inlineState) : inlineState) ??
    createInlineCodeState();
  const pendingStart = nextFenceState.pendingLine
    ? text.length - nextFenceState.pendingLine.text.length
    : -1;
  let beforePendingFence: InlineCodeState["beforePendingFence"];
  const inlineSpans: CodeSpan[] = [];
  const continuation = !carried && text.startsWith("`") ? inlineState?.pendingRun : undefined;
  const cursor = continuation ?? initialState;
  let open = cursor.open;
  let ticks = cursor.ticks;
  let pendingRun = text.length === 0 ? inlineState?.pendingRun : undefined;
  let openStart = open ? 0 : -1;
  let escaped = !open && initialState.escaped === true;

  let i = 0;
  let fenceIndex = 0;
  while (i < text.length) {
    if (pendingStart >= 0 && i >= pendingStart && !beforePendingFence) {
      beforePendingFence = { open, ticks, escaped };
    }
    const fence = fenceSpans[fenceIndex];
    if (fence && i >= fence.start) {
      i = fence.end;
      fenceIndex += 1;
      escaped = false;
      continue;
    }

    if (escaped) {
      escaped = false;
      if (text[i] === "`" || text[i] === "\\") {
        i += 1;
        continue;
      }
    }
    if (text[i] === "\\" && !open) {
      escaped = true;
      i += 1;
      continue;
    }
    if (text[i] !== "`") {
      i += 1;
      continue;
    }

    const runStart = i;
    let runLength = runStart === 0 ? (continuation?.length ?? 0) : 0;
    while (i < text.length && text[i] === "`") {
      runLength += 1;
      i += 1;
    }

    if (i === text.length) {
      pendingRun = { length: runLength, open, ticks };
    }

    if (!open) {
      open = true;
      ticks = runLength;
      openStart = runStart;
      continue;
    }

    if (runLength === ticks) {
      inlineSpans.push({ start: openStart, end: i });
      open = false;
      ticks = 0;
      openStart = -1;
    }
  }

  if (open) {
    inlineSpans.push({ start: openStart, end: text.length });
  }

  return {
    inlineState: {
      open,
      ticks,
      ...(escaped ? { escaped } : {}),
      ...(pendingRun ? { pendingRun } : {}),
      ...(pendingStart >= 0
        ? { beforePendingFence: beforePendingFence ?? { open, ticks, escaped } }
        : {}),
    },
    fenceState: nextFenceState,
    isInside: (index: number) =>
      index >= 0 &&
      index < buffer.length &&
      (isInsideSpan(offset + index, fenceSpans) || isInsideSpan(offset + index, inlineSpans)),
  };
}

function isInsideSpan(index: number, spans: CodeSpan[]): boolean {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const span = spans[middle];
    if (!span) {
      return false;
    }
    if (index >= span.end) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const span = spans[low];
  return span !== undefined && index >= span.start && index < span.end;
}
