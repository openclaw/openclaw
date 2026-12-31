import {
  type ImageOmission,
  omitMessageImages,
} from "../../../packages/agent-core/src/harness/session/image-omission.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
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
  return omitMessageImages(message, { id, mediaFactIndexes: readImageFactIndexes(message) });
}

function countImageBytes(message: AgentMessage): number {
  return (message.role === "user" || message.role === "toolResult") &&
    typeof message.content !== "string"
    ? message.content.reduce(
        (bytes, block) => bytes + (block.type === "image" ? block.data.length : 0),
        0,
      )
    : 0;
}

/**
 * Picks the oldest images to leave out of model requests until `excessBytes` are saved. Images
 * after the last completed reply stay, because the model has not seen them.
 */
export function planImageOmissions(
  entries: readonly SessionEntry[],
  omitted: ReadonlySet<string>,
  excessBytes: number,
): ImageOmission[] | undefined {
  const seenEnd = entries.findLastIndex(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      !isTranscriptArtifactProvider(entry.message.provider) &&
      entry.message.stopReason !== "error" &&
      entry.message.stopReason !== "aborted",
  );
  const omissions: ImageOmission[] = [];
  let remaining = excessBytes;
  for (const entry of entries.slice(0, Math.max(0, seenEnd))) {
    if (remaining <= 0) {
      break;
    }
    const savedBytes =
      entry.type === "message" && !omitted.has(entry.id) ? countImageBytes(entry.message) : 0;
    if (entry.type !== "message" || savedBytes === 0) {
      continue;
    }
    const mediaFactIndexes = readImageFactIndexes(entry.message);
    omissions.push({
      id: entry.id,
      savedBytes,
      ...(mediaFactIndexes ? { mediaFactIndexes } : {}),
    });
    remaining -= savedBytes;
  }
  return remaining <= 0 && omissions.length > 0 ? omissions : undefined;
}
