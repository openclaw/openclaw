import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatGoalDraftMode, ChatInputDraft } from "./chat-types.ts";
import { readHumanMentions } from "./human-mentions.ts";

export type StoredGoalDraft = {
  goalMode?: ChatGoalDraftMode;
  previousInput?: Omit<ChatInputDraft, "chatMessage">;
};

export function storeGoalDraft(goalMode?: ChatGoalDraftMode | null): StoredGoalDraft {
  if (goalMode?.action !== "edit" || typeof goalMode.previousDraft === "string") {
    return goalMode ? { goalMode } : {};
  }
  const { chatMessage, ...previousInput } = goalMode.previousDraft;
  return { goalMode: { ...goalMode, previousDraft: chatMessage }, previousInput };
}

export function readPreviousInput(goalMode: ChatGoalDraftMode | undefined, value: unknown) {
  if (
    goalMode?.action === "edit" &&
    typeof goalMode.previousDraft === "string" &&
    isRecord(value)
  ) {
    return { chatMentions: readHumanMentions(goalMode.previousDraft, value.chatMentions) };
  }
  return undefined;
}

export function restoreGoalDraft({ goalMode, previousInput }: StoredGoalDraft = {}):
  | ChatGoalDraftMode
  | undefined {
  if (goalMode?.action !== "edit" || typeof goalMode.previousDraft !== "string" || !previousInput) {
    return goalMode;
  }
  return { ...goalMode, previousDraft: { chatMessage: goalMode.previousDraft, ...previousInput } };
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
        typeof value.previousDraft === "string"))
  );
}
