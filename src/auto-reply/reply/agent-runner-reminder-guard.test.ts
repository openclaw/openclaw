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

  it("matches claims that a reminder or automation already exists", () => {
    const claim = (text: string) => hasUnbackedReminderCommitment(text, true);
    expect(claim("Done! I've set a reminder for 9am tomorrow.")).toBe(true);
    expect(claim("I have scheduled a daily reminder at 8:00.")).toBe(true);
    expect(claim("I created the automation for Mondays.")).toBe(true);
    expect(claim("Done, reminder set for Friday at noon.")).toBe(true);
    expect(claim("Your reminder has been scheduled.")).toBe(true);
    expect(claim("I've set the timezone to Pacific.")).toBe(false);
    expect(claim("I created the file notes.md.")).toBe(false);
    expect(claim("Should I set a reminder for this?")).toBe(false);
    expect(claim("You don't have any reminders scheduled right now.")).toBe(false);
    expect(claim("No reminders are set for this chat.")).toBe(false);
    expect(claim("You have 3 reminders scheduled this week.")).toBe(false);
    expect(claim("I created no reminders.")).toBe(false);
    expect(claim("I haven't set a reminder yet.")).toBe(false);
    expect(hasUnbackedReminderCommitment("Done! I've set a reminder for 9am tomorrow.")).toBe(
      false,
    );
  });
});

describe("appendUnscheduledReminderNote", () => {
  it("preserves transcript ownership metadata when appending the guard note", () => {
    const payload = setReplyPayloadMetadata(
      { text: "I'll remind you tomorrow." },
      { assistantTranscriptOwned: true },
    );

    const [guarded] = appendUnscheduledReminderNote([payload]);

    expect(guarded?.text).toContain("I did not schedule a reminder");
    expect(getReplyPayloadMetadata(guarded ?? {})).toEqual({
      assistantTranscriptOwned: true,
    });
  });
});
