import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isPendingBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER } from "../../shared/transcript-only-openclaw-assistant.js";

export function isCompletedForkEntry(entry: unknown): boolean {
  if (!isRecord(entry)) {
    return false;
  }
  if (entry.type === "reset" || readBackgroundResultPlacement(entry)) {
    return true;
  }
  const message = isRecord(entry.message) ? entry.message : undefined;
  return (
    message?.role === "assistant" &&
    message.provider !== OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    !isPendingBackgroundResultMessage(message) &&
    message.stopReason !== "toolUse"
  );
}

export function findLastCompletedForkIndex(entries: readonly unknown[]): number {
  let index = entries.findLastIndex(isCompletedForkEntry);
  for (let i = index + 1; index >= 0 && i < entries.length; i++) {
    const entry = entries[i];
    if (!isRecord(entry)) {
      break;
    }
    if (entry.type === "compaction") {
      index = i;
    } else if (
      entry.type !== "thinking_level_change" &&
      entry.type !== "model_change" &&
      !(entry.type === "custom" && entry.customType === "model-snapshot")
    ) {
      break;
    }
  }
  return index;
}
