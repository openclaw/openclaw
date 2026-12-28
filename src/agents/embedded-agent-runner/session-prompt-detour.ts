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

/** The chat's last reply before a run that sends its own prompt series. */
export function findPromptDetourReplyId(entries: readonly SessionEntry[]): string | undefined {
  const end = findSeriesEnd(entries);
  return end?.type === "message" ? end.id : readDetourReplyId(end);
}

function readDetourReplyId(entry: SessionEntry | undefined): string | undefined {
  const data = entry?.type === "custom" && isRecord(entry.data) ? entry.data : undefined;
  return typeof data?.replyId === "string" ? data.replyId : undefined;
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
  const replyAt = entries.findLastIndex((entry) => entry.id === replyId);
  // Found by the input, because a silent reply is not replayed.
  const input = entries
    .slice(0, Math.max(replyAt, 0))
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []))
    .findLast(({ role }) => role === "user" || role === "toolResult");
  const index = messages.findLastIndex(
    ({ role, timestamp }) => role === input?.role && timestamp === input.timestamp,
  );
  const message = messages[index];
  return message?.role === "user" || message?.role === "toolResult"
    ? messages.with(index, { ...message, cacheCheckpoint: true })
    : messages;
}
