import type { ChannelProgressDraftLine } from "openclaw/plugin-sdk/channel-outbound";

const SLACK_REASONING_CARD_CHARS = 240;
const SLACK_REASONING_CARD_LINE_ID_PREFIX = "reasoning:";
const SLACK_REASONING_CARD_TEXT_PREFIX = "🧠 ";
export const SLACK_REASONING_ROLLED_TITLE = "Thinking, continued below";
export const SLACK_REASONING_CONTINUED_TITLE = "Thinking, continued";

export type SlackReasoningCardLine = ChannelProgressDraftLine & { id: string };

export type SlackReasoningCardState = {
  sealed: string[];
  open: string;
  openSealedPrefix: string;
  toolCalls: number;
};

export function createSlackReasoningCardState(): SlackReasoningCardState {
  return { sealed: [], open: "", openSealedPrefix: "", toolCalls: 0 };
}

export function isSlackReasoningCardLine(line: Pick<ChannelProgressDraftLine, "id">): boolean {
  return line.id?.startsWith(SLACK_REASONING_CARD_LINE_ID_PREFIX) === true;
}

function normalizeReasoningText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function segmentReasoningText(text: string, maxChars = SLACK_REASONING_CARD_CHARS): string[] {
  const chars = Array.from(normalizeReasoningText(text));
  return segmentReasoningChars(chars, maxChars).map((segment) =>
    chars.slice(segment.start, segment.end).join("").trim(),
  );
}

function segmentReasoningChars(
  chars: readonly string[],
  maxChars: number,
): Array<{ start: number; end: number }> {
  if (chars.length === 0) {
    return [];
  }
  const offsets = [0];
  for (const char of chars) {
    offsets.push((offsets.at(-1) ?? 0) + char.length);
  }
  const units = (from: number, to: number) => (offsets[to] ?? 0) - (offsets[from] ?? 0);
  const segments: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (units(start, chars.length) > maxChars) {
    let end = start;
    while (end < chars.length && units(start, end + 1) <= maxChars) {
      end += 1;
    }
    let cut = end;
    for (let index = end; units(start, index) > Math.floor(maxChars / 2); index -= 1) {
      if (chars[index] === " ") {
        cut = index;
        break;
      }
    }
    segments.push({ start, end: cut });
    start = cut;
    while (chars[start] === " ") {
      start += 1;
    }
  }
  if (start < chars.length) {
    segments.push({ start, end: chars.length });
  }
  return segments;
}

function resolveOpenReasoningWindow(state: SlackReasoningCardState): {
  chars: string[];
  start: number;
} {
  const chars = Array.from(normalizeReasoningText(state.open));
  const prefix = Array.from(state.openSealedPrefix);
  let start = 0;
  while (start < prefix.length && start < chars.length && chars[start] === prefix[start]) {
    start += 1;
  }
  while (chars[start] === " ") {
    start += 1;
  }
  return { chars, start };
}

function resolveOpenReasoningText(state: SlackReasoningCardState): string {
  const { chars, start } = resolveOpenReasoningWindow(state);
  return chars.slice(start).join("").trim();
}

export function sealSlackReasoningCards(state: SlackReasoningCardState): void {
  state.sealed.push(...segmentReasoningText(resolveOpenReasoningText(state)));
  state.open = "";
  state.openSealedPrefix = "";
}

export function rolloverSlackReasoningCards(
  state: SlackReasoningCardState,
  throughCard: number,
): void {
  const openCards = throughCard - state.sealed.length;
  if (openCards <= 0) {
    return;
  }
  const { chars, start } = resolveOpenReasoningWindow(state);
  const remainder = chars.slice(start);
  const windows = segmentReasoningChars(remainder, SLACK_REASONING_CARD_CHARS);
  state.sealed.push(
    ...windows
      .slice(0, openCards)
      .map((window) => remainder.slice(window.start, window.end).join("").trim()),
  );
  const nextOpen = windows[openCards];
  state.openSealedPrefix = chars
    .slice(0, nextOpen ? start + nextOpen.start : chars.length)
    .join("");
}

function reasoningCardLine(id: string, text: string, done: boolean): SlackReasoningCardLine {
  return {
    id,
    kind: "item",
    text: `${SLACK_REASONING_CARD_TEXT_PREFIX}${text}`,
    label: "Reasoning",
    prefix: false,
    ...(done ? { status: "completed" } : {}),
  };
}

export function planSlackReasoningCards(state: SlackReasoningCardState): SlackReasoningCardLine[] {
  const openSegments = segmentReasoningText(resolveOpenReasoningText(state));
  const segments = [...state.sealed, ...openSegments];
  const openIndex = openSegments.length > 0 ? segments.length - 1 : -1;
  return segments.map((segment, index) =>
    reasoningCardLine(
      `${SLACK_REASONING_CARD_LINE_ID_PREFIX}${index + 1}`,
      segment,
      index !== openIndex,
    ),
  );
}

export function formatReasoningSummaryTitle(params: {
  elapsedMs: number;
  toolCalls: number;
}): string {
  const seconds = Math.max(1, Math.round(params.elapsedMs / 1000));
  const tools =
    params.toolCalls > 0
      ? `, ${params.toolCalls} tool call${params.toolCalls === 1 ? "" : "s"}`
      : "";
  return `Thought for ${seconds}s${tools}`;
}
