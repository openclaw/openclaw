import { describe, expect, it } from "vitest";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import {
  appendUnscheduledReminderNote,
  hasUnbackedReminderCommitment,
} from "./agent-runner-reminder-guard.js";

describe("hasUnbackedReminderCommitment", () => {
  it("matches temporal reminder commitments without flagging plain memory statements", () => {
    expect(hasUnbackedReminderCommitment("I'll remind you tomorrow.")).toBe(true);
    expect(hasUnbackedReminderCommitment("I'll remember to check on that tomorrow.")).toBe(true);
    expect(hasUnbackedReminderCommitment("I'll remember and remind you tomorrow.")).toBe(true);
    expect(hasUnbackedReminderCommitment("I will remember, then follow up next week.")).toBe(true);
    expect(hasUnbackedReminderCommitment("I'll remember that and remind you tomorrow.")).toBe(true);
    expect(hasUnbackedReminderCommitment("I'll remember that and will remind you tomorrow.")).toBe(
      true,
    );
    expect(hasUnbackedReminderCommitment("I'll remember this, then follow up next week.")).toBe(
      true,
    );
    expect(hasUnbackedReminderCommitment("I'll remember that preference.")).toBe(false);
    expect(hasUnbackedReminderCommitment("I'll remember the specifics.")).toBe(false);
    expect(hasUnbackedReminderCommitment("I'll remember to use metric units for you.")).toBe(false);
    expect(
      hasUnbackedReminderCommitment(
        "I'll remember to use metric units when answering distance questions.",
      ),
    ).toBe(false);
  });

  it.each([
    "Done! I've set a reminder for 9am tomorrow.",
    "I have scheduled a daily reminder at 8:00.",
    "I set a reminder for 9am tomorrow.",
    "I created the automation for Mondays.",
    "Done, reminder set for Friday at noon.",
    "Your reminder has been scheduled.",
  ])("checks the direct confirmation only when tool use was observable: %s", (text) => {
    expect(hasUnbackedReminderCommitment(text)).toBe(false);
    expect(hasUnbackedReminderCommitment(text, true)).toBe(true);
  });

  it.each([
    "I've set the timezone to Pacific.",
    "I created the file notes.md.",
    "Should I set a reminder for this?",
    "You don't have any reminders scheduled right now.",
    "No reminders are set for this chat.",
    "You have 3 reminders scheduled this week.",
    "I created no reminders.",
    "I haven't set a reminder yet.",
    "If your reminder is set, it will appear in the list.",
    "If I set a reminder for 9am tomorrow, would that work?",
    "I set a reminder for 9am tomorrow if you enable scheduling.",
    "Your reminder is set for tomorrow, provided you enable scheduling.",
    'The example reads: "Your reminder has been scheduled."',
    "Yesterday I said: Done! I've set a reminder for 9am tomorrow.",
    "Your reminder has not been scheduled.",
  ])("does not treat this as a new confirmation: %s", (text) => {
    expect(hasUnbackedReminderCommitment(text, true)).toBe(false);
  });
});

describe("appendUnscheduledReminderNote", () => {
  it.each([
    "Note: I did not schedule a reminder in this turn, so this will not trigger automatically.",
    "Note: I didn’t create a reminder or automation in this turn. Check whether it already exists before asking me to schedule it.",
  ])("preserves replies that already carry a legacy note", (note) => {
    const text = `I'll remind you tomorrow.\n\n${note}`;
    expect(hasUnbackedReminderCommitment(text, true)).toBe(false);
    expect(appendUnscheduledReminderNote([{ text }], true)).toEqual([{ text }]);
  });

  it("appends the completed note once, to assistant text rather than an error or notice", () => {
    const text = "Your reminder has been scheduled.";
    const status = { text, isStatusNotice: true };
    const error = { text, isError: true };
    const assistant = setReplyPayloadMetadata(
      { text: `${text}  ` },
      { assistantTranscriptOwned: true },
    );
    const last = { text };
    const [keptStatus, keptError, guarded, keptLast] = appendUnscheduledReminderNote(
      [status, error, assistant, last],
      true,
    );
    expect(keptStatus).toBe(status);
    expect(keptError).toBe(error);
    expect(keptLast).toBe(last);
    const expected = `${text}\n\nNote: OpenClaw didn’t create a new reminder or automation. Check whether one already exists before scheduling another.`;
    expect(guarded?.text).toBe(expected);
    expect(getReplyPayloadMetadata(guarded ?? {})).toEqual({ assistantTranscriptOwned: true });
    expect(appendUnscheduledReminderNote([{ text: expected }], true)).toEqual([{ text: expected }]);
  });

  it("preserves transcript ownership metadata when appending the guard note", () => {
    const payload = setReplyPayloadMetadata(
      { text: "I'll remind you tomorrow." },
      { assistantTranscriptOwned: true },
    );

    const [guarded] = appendUnscheduledReminderNote([payload]);

    const expected = `I'll remind you tomorrow.\n\nNote: This reply won’t trigger a reminder on its own.`;
    expect(guarded?.text).toBe(expected);
    expect(appendUnscheduledReminderNote([{ text: expected }])).toEqual([{ text: expected }]);
    expect(getReplyPayloadMetadata(guarded ?? {})).toEqual({
      assistantTranscriptOwned: true,
    });
  });
});
