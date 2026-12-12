import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatGoalDraftMode, HumanMention } from "./chat-types.ts";
import { readHumanMentions } from "./human-mentions.ts";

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

// Released readers reject the whole draft on unknown goalMode keys. Keep the
// selection on the containing record, under the same draft revision.
export function storedGoalDraftFields(mode: ChatGoalDraftMode) {
  if (mode.action === "start") {
    return { goalMode: mode };
  }
  const { previousMentions, ...goalMode } = mode;
  return {
    goalMode,
    ...(previousMentions?.length ? { goalPreviousMentions: previousMentions } : {}),
  };
}

export function restoreGoalDraftMode(
  record:
    | {
        goalMode?: ChatGoalDraftMode;
        goalPreviousMentions?: readonly HumanMention[];
      }
    | null
    | undefined,
): ChatGoalDraftMode | undefined {
  const { goalMode, goalPreviousMentions } = record ?? {};
  return goalMode?.action === "edit" && goalPreviousMentions
    ? { ...goalMode, previousMentions: goalPreviousMentions }
    : goalMode;
}

export function readGoalPreviousMentions(mode: ChatGoalDraftMode | undefined, value: unknown) {
  return mode?.action === "edit" ? readHumanMentions(mode.previousDraft, value) : undefined;
}
