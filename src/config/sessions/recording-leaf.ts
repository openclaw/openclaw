import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { PREPARED_ASSISTANT_MAX_NEWER_MESSAGES } from "./transcript-append-parent.js";
import type { RecordingLeaf } from "./transcript-entry-anchor.js";
import { resolveSessionTranscriptActiveLeafEntryId } from "./transcript-tree.js";

export function assertRecordingTarget(
  target: RecordingLeaf,
  tail: string | null,
  after: (leaf: string) => Iterable<unknown>,
) {
  const leaf = target && typeof target === "object" ? target.leaf : target;
  if (leaf === tail) {
    return;
  }
  if (target && typeof target === "object" && tail) {
    let parent = target.leaf;
    let count = 0;
    let replied = false;
    for (const event of after(parent)) {
      if (
        !isRecord(event) ||
        typeof event.id !== "string" ||
        event.parentId !== parent ||
        ++count > PREPARED_ASSISTANT_MAX_NEWER_MESSAGES
      ) {
        throw new Error("active-leaf-changed");
      }
      if (event.type === "message") {
        const message = event.message;
        if (
          !isRecord(message) ||
          (message.role !== "assistant" && message.role !== "toolResult") ||
          readSessionTranscriptRunId(message) !== target.runId
        ) {
          throw new Error("active-leaf-changed");
        }
        replied = true;
      } else if (
        !replied ||
        event.type !== "custom" ||
        event.customType !== "openclaw:bootstrap-context:full"
      ) {
        throw new Error("active-leaf-changed");
      }
      parent = event.id;
    }
    if (replied && parent === tail) {
      return;
    }
  }
  throw new Error("active-leaf-changed");
}

export function assertMemoryRecordingLeaf(
  rows: readonly { event: unknown }[],
  target: RecordingLeaf,
) {
  const events = rows.map(({ event }) => event);
  assertRecordingTarget(
    target,
    resolveSessionTranscriptActiveLeafEntryId(events) ?? null,
    (leaf) => {
      const index = events.findLastIndex((event) => isRecord(event) && event.id === leaf);
      return index < 0
        ? []
        : events.slice(index + 1, index + PREPARED_ASSISTANT_MAX_NEWER_MESSAGES + 2);
    },
  );
}
