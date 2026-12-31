import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  type ImageOmission,
  omitMessageImages,
} from "../../../packages/agent-core/src/harness/session/image-omission.js";
import {
  isCompletedModelReply,
  releasesEarlierImages,
} from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import {
  isImageMediaFact,
  readPersistedMediaFacts,
  readRuntimePromptMediaFacts,
} from "../../media/media-facts.js";
import type { SessionEntry } from "./session-manager-types.js";

function readImageFactIndexes(message: AgentMessage): number[] | undefined {
  const media = readRuntimePromptMediaFacts(message) ?? readPersistedMediaFacts(message);
  return media?.flatMap((fact, index) => (isImageMediaFact(fact) ? [index] : []));
}

export function withoutImages(message: AgentMessage, id?: string): AgentMessage {
  return "content" in message &&
    Array.isArray(message.content) &&
    message.content.some((block) => asOptionalRecord(block)?.type === "image")
    ? omitMessageImages(message, { id, mediaFactIndexes: readImageFactIndexes(message) })
    : message;
}

function readUnseenImageMessages(entry: SessionEntry | undefined): string[] {
  const ids =
    entry?.type === "compaction" ? asOptionalRecord(entry.details)?.unseenImageMessages : undefined;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

/**
 * Messages whose images leave the history before a completed reply. An unknown `firstKeptEntryId`
 * is the new checkpoint itself, which keeps no messages. The previous checkpoint names the ones it
 * removed, because a bounded read no longer loads them.
 */
export function findUnseenImageMessages(
  entries: readonly SessionEntry[],
  firstKeptEntryId: string,
): string[] {
  const seenEnd = entries.findLastIndex(
    (entry) => entry.type === "message" && isCompletedModelReply(entry.message),
  );
  const keptStart = entries.findIndex((entry) => entry.id === firstKeptEntryId);
  const removed = entries
    .slice(seenEnd + 1, keptStart < 0 ? undefined : keptStart)
    .flatMap((entry) =>
      entry.type === "message" &&
      omitMessageImages(entry.message, {
        mediaFactIndexes: readImageFactIndexes(entry.message),
      }) !== entry.message
        ? [entry.id]
        : [],
    );
  const previous = entries.slice(seenEnd + 1).findLast((entry) => entry.type === "compaction");
  return [...new Set([...readUnseenImageMessages(previous), ...removed])];
}

function imageDataLength(block: unknown): number {
  const image = asOptionalRecord(block);
  return image?.type === "image" && typeof image.data === "string" ? image.data.length : 0;
}

export function countImageBytes(message: AgentMessage): number {
  return (message.role === "user" || message.role === "toolResult") &&
    Array.isArray(message.content)
    ? message.content.reduce((bytes, block) => bytes + imageDataLength(block), 0)
    : 0;
}

export function measureEntryBytes(entry: SessionEntry | undefined): number {
  if (
    entry?.type !== "message" ||
    (entry.message.role !== "user" && entry.message.role !== "toolResult") ||
    !Array.isArray(entry.message.content)
  ) {
    return Buffer.byteLength(JSON.stringify(entry), "utf8");
  }
  const content = entry.message.content.map((block) =>
    imageDataLength(block) > 0 ? { ...block, data: "" } : block,
  );
  return (
    countImageBytes(entry.message) +
    Buffer.byteLength(JSON.stringify({ ...entry, message: { ...entry.message, content } }), "utf8")
  );
}

/**
 * Picks the oldest images to leave out of model requests until `excessBytes` are saved. Images
 * after the last completed reply or failed request stay, because the model has not seen them.
 */
export function planImageOmissions(
  entries: readonly SessionEntry[],
  omitted: ReadonlySet<string>,
  excessBytes: number,
  measureAttachedImages: (message: AgentMessage) => number = () => 0,
): ImageOmission[] | undefined {
  const seenEnd = entries.findLastIndex(
    (entry) => entry.type === "message" && releasesEarlierImages(entry.message),
  );
  const omissions: ImageOmission[] = [];
  let remaining = excessBytes;
  for (const entry of entries.slice(0, Math.max(0, seenEnd))) {
    if (remaining <= 0) {
      break;
    }
    const savedBytes =
      entry.type === "message" && !omitted.has(entry.id) ? countImageBytes(entry.message) : 0;
    const attachedBytes =
      entry.type === "message" && !omitted.has(entry.id) ? measureAttachedImages(entry.message) : 0;
    if (entry.type !== "message" || savedBytes + attachedBytes === 0) {
      continue;
    }
    const mediaFactIndexes = readImageFactIndexes(entry.message);
    omissions.push({
      id: entry.id,
      savedBytes,
      ...(mediaFactIndexes ? { mediaFactIndexes } : {}),
    });
    remaining -= savedBytes + attachedBytes;
  }
  return remaining <= 0 && omissions.length > 0 ? omissions : undefined;
}
