export type ProtectionScanState = {
  fenceChar: "`" | "~" | undefined;
  fenceLength: number;
  paragraphAmbiguous: boolean;
  blockAmbiguous: boolean;
  structuralUnknown: boolean;
  partialLine: string;
};

export function createProtectionScanState(): ProtectionScanState {
  return {
    fenceChar: undefined,
    fenceLength: 0,
    paragraphAmbiguous: false,
    blockAmbiguous: false,
    structuralUnknown: false,
    partialLine: "",
  };
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const BLANK_LINE = /^[ \t]*$/;
const CARRIAGE_RETURN_WITHOUT_LF = /\r(?!\n)/;
const UNCLASSIFIED_FENCE_DELIMITER = /`{3,}|~{3,}/;
const UNMODELED_BLOCK_START = /^(?: {0,3}(?:>|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$))| {4,}| *\t)/;

function applyLine(state: ProtectionScanState, line: string): void {
  if (state.structuralUnknown) {
    return;
  }
  if (state.fenceChar) {
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    const run = close?.[1];
    if (run && run[0] === state.fenceChar && run.length >= state.fenceLength) {
      state.fenceChar = undefined;
      state.fenceLength = 0;
    }
    return;
  }
  if (BLANK_LINE.test(line)) {
    state.paragraphAmbiguous = false;
    state.blockAmbiguous = false;
    return;
  }
  const open = FENCE_OPEN.exec(line);
  const marker = open?.[1];
  if (marker) {
    const infoString = line.slice(open[0].length);
    if (
      state.paragraphAmbiguous ||
      open[0].length !== marker.length ||
      (marker[0] === "`" && infoString.includes("`"))
    ) {
      state.structuralUnknown = true;
      return;
    }
    state.fenceChar = marker[0] === "~" ? "~" : "`";
    state.fenceLength = marker.length;
    return;
  }
  if (UNCLASSIFIED_FENCE_DELIMITER.test(line)) {
    state.structuralUnknown = true;
    return;
  }
  if (UNMODELED_BLOCK_START.test(line)) {
    state.paragraphAmbiguous = true;
    state.blockAmbiguous ||= / {4}|\t/.test(line);
  }
  if (line.includes("`") || state.blockAmbiguous) {
    state.paragraphAmbiguous = true;
  }
}

export function advanceProtectionScanState(state: ProtectionScanState, text: string): void {
  if (!text) {
    return;
  }
  if (CARRIAGE_RETURN_WITHOUT_LF.test(text)) {
    state.structuralUnknown = true;
    return;
  }
  let newline = text.indexOf("\n");
  if (newline === -1) {
    state.partialLine += text;
    return;
  }
  let line = (state.partialLine + text.slice(0, newline)).replace(/\r$/, "");
  applyLine(state, line);
  let cursor = newline + 1;
  newline = text.indexOf("\n", cursor);
  while (newline !== -1) {
    line = text.slice(cursor, newline).replace(/\r$/, "");
    applyLine(state, line);
    cursor = newline + 1;
    newline = text.indexOf("\n", cursor);
  }
  state.partialLine = text.slice(cursor);
}

export function resolveProtectionFastPath(
  carried: ProtectionScanState,
  incoming: string,
  from = 0,
): ((offset: number) => boolean) | undefined {
  if (carried.structuralUnknown) {
    return undefined;
  }
  if (CARRIAGE_RETURN_WITHOUT_LF.test(incoming)) {
    return undefined;
  }
  const state = { ...carried };
  const lineStarts: Array<[start: number, isProtected: boolean]> = [];
  let index = 0;
  for (;;) {
    if (index >= incoming.length && !state.partialLine) {
      break;
    }
    const newline = incoming.indexOf("\n", index);
    const complete = newline !== -1;
    const line =
      `${state.partialLine}${incoming.slice(index, complete ? newline : undefined)}`.replace(
        /\r$/,
        "",
      );
    const lineStartAbsolute = index - state.partialLine.length;
    if (state.fenceChar) {
      lineStarts.push([lineStartAbsolute, true]);
    } else {
      const probe = { ...state };
      applyLine(probe, line);
      if ((probe.paragraphAmbiguous || probe.structuralUnknown) && (!complete || newline >= from)) {
        return undefined;
      }
      lineStarts.push([lineStartAbsolute, Boolean(probe.fenceChar)]);
    }
    if (!complete) {
      break;
    }
    applyLine(state, line);
    state.partialLine = "";
    index = newline + 1;
  }
  let cursor = -1;
  let isProtected = false;
  return (offset: number) => {
    while (cursor + 1 < lineStarts.length) {
      const next = lineStarts[cursor + 1];
      if (next === undefined || next[0] > offset) {
        break;
      }
      cursor += 1;
      isProtected = next[1];
    }
    return isProtected;
  };
}
