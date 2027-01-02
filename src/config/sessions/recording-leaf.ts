import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { PREPARED_ASSISTANT_MAX_NEWER_MESSAGES } from "./transcript-append-parent.js";
import type { RecordingLeaf } from "./transcript-entry-anchor.js";
import { resolveSessionTranscriptActiveLeafEntryId } from "./transcript-tree.js";

export function assertRecordingTarget(
  target: RecordingLeaf,
  tail: string | null,
  from: (leaf: string) => Iterable<unknown>,
) {
  const leaf = target && typeof target === "object" ? target.leaf : target;
  if (leaf === tail) {
    return;
  }
  if (target && typeof target === "object" && tail) {
    let parent: string | undefined;
    let count = 0;
    let replied = false;
    for (const event of from(target.leaf)) {
      if (!isRecord(event) || typeof event.id !== "string") {
        throw new Error("active-leaf-changed");
      }
      const message =
        event.type === "message" && isRecord(event.message) ? event.message : undefined;
      const sameRun = message && readSessionTranscriptRunId(message) === target.runId;
      if (parent === undefined) {
        if (event.id !== target.leaf) {
          throw new Error("active-leaf-changed");
        }
        replied = Boolean(sameRun && message.role === "assistant");
      } else if (event.parentId !== parent || ++count > PREPARED_ASSISTANT_MAX_NEWER_MESSAGES) {
        throw new Error("active-leaf-changed");
      } else if (sameRun && (message.role === "assistant" || message.role === "toolResult")) {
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
        : events.slice(index, index + PREPARED_ASSISTANT_MAX_NEWER_MESSAGES + 2);
    },
  );
}
