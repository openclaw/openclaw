import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { LiveToolOutput, ToolCard } from "./chat-types.ts";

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
