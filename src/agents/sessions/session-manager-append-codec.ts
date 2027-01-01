import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionTranscriptContextVersion } from "../../config/sessions/session-accessor.sqlite-contract.js";
import {
  findSessionTranscriptHeader,
  isIndexedSessionEntry,
  parseOpaqueLeafEntry,
} from "../../config/sessions/session-entry-codec.js";
import type { SessionMetadataOperations } from "../../config/sessions/session-manager-write-contract.js";
import type { SessionHeader, SessionEntry, SessionLeafControl } from "./session-manager-types.js";

export function decodeMetadataAppendEvent(
  input: SessionMetadataOperations["session.metadata.append"]["input"],
): SessionHeader | SessionEntry | SessionLeafControl {
  const event: unknown =
    typeof input.event === "string"
      ? JSON.parse(input.event)
      : { ...input.event, message: JSON.parse(input.message?.messageJson ?? "null") };
  if (isIndexedSessionEntry(event)) {
    if ((event.type === "message") !== (typeof input.event !== "string")) {
      throw new Error("Session message append requires prepared storage bytes");
    }
    return event;
  }
  const header = findSessionTranscriptHeader([event]);
  if (header) {
    return header;
  }
  const leaf = parseOpaqueLeafEntry(event);
  if (leaf && isRecord(event) && typeof event.timestamp === "string") {
    return { ...leaf, type: "leaf", timestamp: event.timestamp };
  }
  throw new Error("Invalid serialized session transcript entry");
}

export function transcriptAppendNeedsReload(
  before: SessionTranscriptContextVersion,
  loaded: SessionTranscriptContextVersion | undefined,
  adoptedMessage = false,
): boolean {
  return (
    loaded !== undefined &&
    (before.generation !== loaded.generation ||
      before.rawSeq !== loaded.rawSeq ||
      (adoptedMessage && before.updatedAt !== loaded.updatedAt))
  );
}

export function sessionMetadataAppendNeedsReload(
  input: SessionMetadataOperations["session.metadata.append"]["input"],
  value: SessionMetadataOperations["session.metadata.append"]["output"],
): boolean {
  const event = typeof input.event === "string" ? decodeMetadataAppendEvent(input) : input.event;
  if (event.type === "session" || !input.view || !value.snapshot.ok) {
    return false;
  }
  const committed = value.snapshot.value;
  const result = committed.result;
  if (!result) {
    return false;
  }
  const adoptedMessage = "messageId" in result && result.messageId !== event.id;
  if (!result.appended) {
    return adoptedMessage;
  }
  const parent = "effectiveParentId" in result ? result.effectiveParentId : undefined;
  return (
    transcriptAppendNeedsReload(committed.before, input.view.loadedVersion, adoptedMessage) ||
    (parent !== undefined && parent !== event.parentId) ||
    (value.initialModelParentId !== undefined &&
      value.initialModelParentId !== input.initialModel?.parentId)
  );
}
