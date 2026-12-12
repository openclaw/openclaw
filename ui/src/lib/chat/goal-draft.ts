import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatGoalDraftMode } from "./chat-types.ts";
import { readHumanMentions } from "./human-mentions.ts";

function isPreviousDraft(value: unknown): boolean {
  return (
    typeof value === "string" ||
    (isRecord(value) &&
      typeof value.chatMessage === "string" &&
      Object.keys(value).every((key) => key === "chatMessage" || key === "chatMentions") &&
      (value.chatMentions === undefined ||
        Boolean(readHumanMentions(value.chatMessage, value.chatMentions))))
  );
}

/** Browser drafts keep their interpretation with their text, including after reload. */
export function isChatGoalDraftMode(value: unknown): value is ChatGoalDraftMode {
  if (!isRecord(value) || (value.sessionId !== undefined && typeof value.sessionId !== "string")) {
    return false;
  }
  const allowed =
    value.action === "start"
      ? ["action", "sessionId", "fromCommand"]
      : ["action", "sessionId", "goalId", "previousDraft"];
  return (
    Object.keys(value).every((key) => allowed.includes(key)) &&
    ((value.action === "start" &&
      (value.fromCommand === undefined || value.fromCommand === true)) ||
      (value.action === "edit" &&
        typeof value.goalId === "string" &&
        value.goalId.length > 0 &&
        isPreviousDraft(value.previousDraft)))
  );
}
