import { expect, it } from "vitest";
import {
  isChatGoalDraftMode,
  readGoalPreviousMentions,
  storedGoalDraftFields,
  restoreGoalDraftMode,
} from "./goal-draft.ts";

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
    expect(isChatGoalDraftMode(mode)).toBe(true);
  }
  expect(isChatGoalDraftMode({ action: "start", fromCommand: "true" })).toBe(false);
  expect(
    isChatGoalDraftMode({
      action: "edit",
      goalId: "saved-goal",
      previousDraft: "draft",
      fromCommand: true,
    }),
  ).toBe(false);
});

it("keeps the released goal envelope and only binds valid selections to the suspended text", () => {
  const mode = { action: "edit", goalId: "goal", previousDraft: "Ask @Alex" } as const;
  const previousMentions = [{ profileId: "alex", start: 4, end: 9 }];
  const stored = storedGoalDraftFields({ ...mode, previousMentions });
  expect(stored).toEqual({ goalMode: mode, goalPreviousMentions: previousMentions });
  expect(isChatGoalDraftMode(stored.goalMode)).toBe(true);
  expect(restoreGoalDraftMode(stored)).toEqual({ ...mode, previousMentions });
  expect(restoreGoalDraftMode({ goalMode: mode })).toEqual(mode);
  for (const invalid of [
    [{ profileId: "alex", start: 0, end: 5 }],
    [{ profileId: "alex", start: 4, end: 10 }],
    [{ profileId: "", start: 4, end: 9 }],
  ]) {
    expect(readGoalPreviousMentions(mode, invalid)).toBeUndefined();
  }
});
