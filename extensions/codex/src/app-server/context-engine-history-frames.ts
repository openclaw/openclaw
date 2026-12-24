import { findExternalContentFrames } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import {
  CODEX_TURN_ABORT_MARKER_END,
  CODEX_TURN_ABORT_MARKER_START,
} from "./attempt-notifications.js";

const FRAMES = [
  ['<file name="', "</file>"],
  ["<prompt-data>", "</prompt-data>"],
  ["<<<BEGIN_UNTRUSTED_EXEC_OUTPUT>>>", "<<<END_UNTRUSTED_EXEC_OUTPUT>>>"],
  [CODEX_TURN_ABORT_MARKER_START, CODEX_TURN_ABORT_MARKER_END],
] as const;

export type Frame = { start: number; end: number };

function pairMarkers(text: string, opening: string, closing: string) {
  const frames: Frame[] = [];
  const ends: number[] = [];
  for (const { 0: marker, index } of [
    ...text.matchAll(new RegExp(`${opening}|${closing}`, "gu")),
  ].toReversed()) {
    if (marker === closing) {
      ends.push(index + closing.length);
      continue;
    }
    const end = ends.pop();
    if (end !== undefined) {
      frames.push({ start: index, end });
    }
  }
  return frames;
}

export function findFrames(text: string): Frame[] {
  const found = [
    ...findExternalContentFrames(text),
    ...FRAMES.flatMap(([opening, closing]) => pairMarkers(text, opening, closing)),
  ];
  const frames: Frame[] = [];
  for (const { start, end } of found.toSorted((left, right) => left.start - right.start)) {
    const last = frames.at(-1);
    if (last && start < last.end) {
      last.end = Math.max(last.end, end);
    } else {
      frames.push({ start, end });
    }
  }
  return frames;
}
