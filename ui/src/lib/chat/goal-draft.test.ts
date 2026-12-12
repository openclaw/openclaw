import { expect, it } from "vitest";
import { readChatGoalDraftMode } from "./goal-draft.ts";

it("retains existing saved manual Goal modes alongside command-origin creation", () => {
  for (const mode of [
    { action: "start" },
    { action: "start", sessionId: "saved-session" },
    {
      action: "edit",
      sessionId: "saved-session",
      goalId: "saved-goal",
      previousDraft: "ordinary chat draft",
    },
    { action: "start", fromCommand: true },
  ]) {
    expect(readChatGoalDraftMode(mode)).toEqual(mode);
  }
  expect(readChatGoalDraftMode({ action: "start", fromCommand: "true" })).toBeUndefined();
  expect(
    readChatGoalDraftMode({
      action: "edit",
      goalId: "saved-goal",
      previousDraft: "draft",
      fromCommand: true,
    }),
  ).toBeUndefined();
});

it("keeps the previous draft without binding stale or malformed recipients", () => {
  const mode = { action: "edit", goalId: "goal", previousDraft: "Ask @Alex" };
  for (const previousMentions of [
    [{ profileId: "alex", start: 0, end: 5 }],
    [{ profileId: "alex", start: 4, end: 10 }],
    [{ profileId: "", start: 4, end: 9 }],
  ]) {
    expect(readChatGoalDraftMode({ ...mode, previousMentions })).toEqual(mode);
  }
});
