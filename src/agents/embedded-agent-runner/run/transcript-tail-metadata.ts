import { isTranscriptOnlyOpenClawAssistantMessage } from "../../../shared/transcript-only-openclaw-assistant.js";
import type { SessionManager } from "../../sessions/index.js";
import { keepPendingResults } from "../../sessions/session-manager-view-types.js";

export const preserveTrailingTranscriptMetadata = (
  entry: ReturnType<SessionManager["getEntries"]>[number],
) =>
  entry.type === "custom" ||
  entry.type === "label" ||
  entry.type === "session_info" ||
  (entry.type === "message" && isTranscriptOnlyOpenClawAssistantMessage(entry.message));

export const failedReplyTrimOptions = {
  preserveTrailing: preserveTrailingTranscriptMetadata,
  [keepPendingResults]: true,
} as const;
