import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatGoalDraftMode, ChatInputDraft } from "./chat-types.ts";
import { readHumanMentions } from "./human-mentions.ts";

export type StoredGoalDraft = {
  goalMode?: ChatGoalDraftMode<string>;
  previousInput?: Omit<ChatInputDraft, "chatMessage"> & { attachmentSignature?: string };
};

export function storeGoalDraft(goalMode?: ChatGoalDraftMode | null): StoredGoalDraft {
  if (goalMode?.action !== "edit") {
    return { goalMode: goalMode ?? undefined };
  }
  const { chatMessage, chatMentions, attachmentSignature } = goalMode.previousDraft;
  return {
    goalMode: { ...goalMode, previousDraft: chatMessage },
    previousInput: { chatMentions, ...(attachmentSignature ? { attachmentSignature } : {}) },
  };
}

export function readPreviousInput(goalMode: ChatGoalDraftMode<string> | undefined, value: unknown) {
  if (goalMode?.action === "edit" && isRecord(value)) {
    return {
      chatMentions: readHumanMentions(goalMode.previousDraft, value.chatMentions),
      ...(typeof value.attachmentSignature === "string" && value.attachmentSignature
        ? { attachmentSignature: value.attachmentSignature }
        : {}),
    };
  }
  return undefined;
}

export function restoreGoalDraft({ goalMode, previousInput }: StoredGoalDraft = {}):
  | ChatGoalDraftMode
  | undefined {
  if (goalMode?.action !== "edit") {
    return goalMode;
  }
  return { ...goalMode, previousDraft: { chatMessage: goalMode.previousDraft, ...previousInput } };
}

export function isChatGoalDraftMode(value: unknown): value is ChatGoalDraftMode<string> {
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
