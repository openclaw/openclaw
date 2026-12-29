import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isPendingBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER } from "../../shared/transcript-only-openclaw-assistant.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";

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

export function countSettledForkEntries(following: Iterable<unknown>): number {
  let visited = 0;
  let settled = 0;
  for (const entry of following) {
    visited++;
    if (!isIndexedSessionEntry(entry)) {
      break;
    }
    if (entry.type === "compaction") {
      settled = visited;
    } else if (
      entry.type !== "thinking_level_change" &&
      entry.type !== "model_change" &&
      !(entry.type === "custom" && entry.customType === "model-snapshot")
    ) {
      break;
    }
  }
  return settled;
}

export function findLastCompletedForkIndex(entries: readonly unknown[]): number {
  const index = entries.findLastIndex(isCompletedForkEntry);
  return index < 0 ? index : index + countSettledForkEntries(entries.slice(index + 1));
}
