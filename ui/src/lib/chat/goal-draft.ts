import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatGoalDraftMode } from "./chat-types.ts";
import { readHumanMentions } from "./human-mentions.ts";

/** Browser drafts keep their interpretation with their text, including after reload. */
export function readChatGoalDraftMode(value: unknown): ChatGoalDraftMode | undefined {
  if (!isRecord(value) || (value.sessionId !== undefined && typeof value.sessionId !== "string")) {
    return undefined;
  }
  const allowed =
    value.action === "start"
      ? ["action", "sessionId", "fromCommand"]
      : ["action", "sessionId", "goalId", "previousDraft", "previousMentions"];
  if (!Object.keys(value).every((key) => allowed.includes(key))) {
    return undefined;
  }
  const session = value.sessionId === undefined ? {} : { sessionId: value.sessionId };
  if (value.action === "start" && (value.fromCommand === undefined || value.fromCommand === true)) {
    return { action: "start", ...session, ...(value.fromCommand ? { fromCommand: true } : {}) };
  }
  if (
    value.action !== "edit" ||
    typeof value.goalId !== "string" ||
    !value.goalId ||
    typeof value.previousDraft !== "string"
  ) {
    return undefined;
  }
  const previousMentions = readHumanMentions(value.previousDraft, value.previousMentions);
  return {
    action: "edit",
    ...session,
    goalId: value.goalId,
    previousDraft: value.previousDraft,
    ...(previousMentions ? { previousMentions } : {}),
  };
}
