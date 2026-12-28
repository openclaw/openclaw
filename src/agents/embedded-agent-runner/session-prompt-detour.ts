import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { AgentMessage } from "../runtime/index.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";

export const PROMPT_DETOUR_CUSTOM_TYPE = "openclaw.prompt-detour";

/** The newest reply or detour in the current history. A detour stands for the replies before it. */
function findSeriesEnd(entries: readonly SessionEntry[]): SessionEntry | undefined {
  return entries.findLast(
    (entry) =>
      entry.type === "compaction" ||
      entry.type === "reset" ||
      (entry.type === "custom" && entry.customType === PROMPT_DETOUR_CUSTOM_TYPE) ||
      (entry.type === "message" &&
        entry.message.role === "assistant" &&
        !isTranscriptArtifactProvider(entry.message.provider) &&
        entry.message.stopReason !== "error" &&
        entry.message.stopReason !== "aborted"),
  );
}

function readDetourReplyId(entry: SessionEntry | undefined): string | undefined {
  return entry?.type === "custom" && isRecord(entry.data) && typeof entry.data.replyId === "string"
    ? entry.data.replyId
    : undefined;
}

/** The chat's last reply before a run that sends its own prompt series. */
export function findPromptDetourReplyId(entries: readonly SessionEntry[]): string | undefined {
  const end = findSeriesEnd(entries);
  return end?.type === "message" ? end.id : readDetourReplyId(end);
}

/**
 * Marks the last input of the chat's own previous request when only detours ran since. Their
 * requests wrote no cache that this one can read, so a provider must look back past them.
 */
export function markPromptDetourCheckpoint(
  messages: AgentMessage[],
  entries: readonly SessionEntry[],
): AgentMessage[] {
  const replyId = readDetourReplyId(findSeriesEnd(entries));
  const reply = replyId && entries.findLast((entry) => entry.id === replyId);
  if (!reply || reply.type !== "message") {
    return messages;
  }
  const { timestamp } = reply.message;
  const replyIndex = messages.findLastIndex(
    (message) => message.role === "assistant" && message.timestamp === timestamp,
  );
  const index = messages.findLastIndex(
    ({ role }, at) => at < replyIndex && (role === "user" || role === "toolResult"),
  );
  const message = messages[index];
  return message?.role === "user" || message?.role === "toolResult"
    ? messages.with(index, { ...message, cacheCheckpoint: true })
    : messages;
}
