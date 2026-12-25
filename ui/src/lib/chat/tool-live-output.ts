import {
  asNullableObjectRecord as readRecord,
  isRecord,
} from "@openclaw/normalization-core/record-coerce";
import type { LiveToolOutput, ToolCard } from "./chat-types.ts";
import type { DiffStat } from "./tool-call-diff.ts";

export type ToolCardOutput = Pick<ToolCard, "outputText" | "liveOutput">;
export const liveToolDisplays = new WeakMap<object, ToolCardOutput>();

export function readLiveToolOutput(value: unknown): LiveToolOutput | undefined {
  return isRecord(value) &&
    typeof value.text === "string" &&
    typeof value.omittedChars === "number" &&
    Number.isSafeInteger(value.omittedChars) &&
    value.omittedChars >= 0
    ? { text: value.text, omittedChars: value.omittedChars }
    : undefined;
}

export function readLiveDiffStat(value: unknown): DiffStat | undefined {
  const diff = readRecord(value);
  const added = diff?.added;
  const removed = diff?.removed;
  return typeof added === "number" &&
    Number.isInteger(added) &&
    added >= 0 &&
    typeof removed === "number" &&
    Number.isInteger(removed) &&
    removed >= 0
    ? { added, removed }
    : undefined;
}
