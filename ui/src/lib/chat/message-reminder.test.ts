import { describe, expect, it } from "vitest";
import {
  REMINDER_QUOTE_MAX_CHARS,
  buildReminderJobSpec,
  parseReminderDateTimeLocal,
  reminderJobMessage,
  reminderMessageSummary,
  reminderPresetDueAt,
  resolveReminderDueAt,
} from "./message-reminder.ts";

const NOW = new Date("2026-12-10T14:30:00.000Z");

describe("message reminder timing", () => {
  it("adds ten minutes and one hour to the current clock", () => {
    expect(reminderPresetDueAt("in10m", NOW)).toBe(NOW.getTime() + 10 * 60_000);
    expect(reminderPresetDueAt("in1h", NOW)).toBe(NOW.getTime() + 60 * 60_000);
  });

  it("schedules tomorrow morning at 09:00 local time", () => {
    const due = new Date(reminderPresetDueAt("tomorrow9", NOW) ?? 0);
    const expected = new Date(NOW);
    expected.setDate(expected.getDate() + 1);
    expected.setHours(9, 0, 0, 0);
    expect(due.getTime()).toBe(expected.getTime());
    expect(due.getHours()).toBe(9);
    expect(due.getMinutes()).toBe(0);
  });

  it("reads a datetime-local value as local wall-clock time", () => {
    const parsed = parseReminderDateTimeLocal("2026-12-11T08:15");
    expect(parsed).not.toBeNull();
    const due = new Date(parsed ?? 0);
    expect(due.getFullYear()).toBe(2026);
    expect(due.getMonth()).toBe(11);
    expect(due.getDate()).toBe(11);
    expect(due.getHours()).toBe(8);
    expect(due.getMinutes()).toBe(15);
  });

  it("rejects blank and unparseable datetime-local values", () => {
    expect(parseReminderDateTimeLocal("")).toBeNull();
    expect(parseReminderDateTimeLocal("   ")).toBeNull();
    expect(parseReminderDateTimeLocal("not-a-date")).toBeNull();
  });

  it("prefers a custom time over the preset and rejects past times", () => {
    expect(
      resolveReminderDueAt({ preset: "in1h", dateTimeLocal: "2026-12-12T09:00", now: NOW }),
    ).toBe(parseReminderDateTimeLocal("2026-12-12T09:00"));
    expect(resolveReminderDueAt({ preset: "in10m", now: NOW })).toBe(NOW.getTime() + 10 * 60_000);
    expect(resolveReminderDueAt({ dateTimeLocal: "2020-01-01T00:00", now: NOW })).toBeNull();
    expect(resolveReminderDueAt({ now: NOW })).toBeNull();
  });
});

describe("reminder copy", () => {
  it("collapses whitespace and truncates the summary", () => {
    expect(reminderMessageSummary("  ship   the\nfix  ")).toBe("ship the fix");
    const long = reminderMessageSummary("x".repeat(200), 10);
    expect(long).toBe(`${"x".repeat(9)}…`);
  });

  it("quotes every line of the original message and caps long ones", () => {
    const message = reminderJobMessage({
      messageText: "deploy failed on main\nretry after the freeze",
      dueAt: NOW.getTime(),
      sessionKey: "agent:main:chat",
    });
    expect(message).toContain("> deploy failed on main");
    expect(message).toContain("> retry after the freeze");
    expect(message).toContain(NOW.toISOString());

    const long = reminderJobMessage({
      messageText: "y".repeat(REMINDER_QUOTE_MAX_CHARS + 200),
      dueAt: NOW.getTime(),
      sessionKey: "agent:main:chat",
    });
    expect(long).toContain("…");
    expect(long.length).toBeLessThan(REMINDER_QUOTE_MAX_CHARS + 600);
  });

  it("includes an optional note and omits empty ones", () => {
    const withNote = reminderJobMessage({
      messageText: "check the cluster",
      note: "  before standup ",
      dueAt: NOW.getTime(),
      sessionKey: "agent:main:chat",
    });
    expect(withNote).toContain("What I wanted to remember: before standup");

    const withoutNote = reminderJobMessage({
      messageText: "check the cluster",
      note: "   ",
      dueAt: NOW.getTime(),
      sessionKey: "agent:main:chat",
    });
    expect(withoutNote).not.toContain("What I wanted to remember");
  });
});

describe("reminder job spec", () => {
  it("builds a one-shot job that runs inside the originating conversation", () => {
    const dueAt = NOW.getTime() + 10 * 60_000;
    const spec = buildReminderJobSpec({
      sessionKey: "agent:main:chat-42",
      messageText: "Follow up with the vendor",
      dueAt,
      agentId: " main ",
    });
    expect(spec.schedule).toEqual({ kind: "at", at: new Date(dueAt).toISOString() });
    expect(spec.deleteAfterRun).toBe(true);
    expect(spec.enabled).toBe(true);
    expect(spec.sessionKey).toBe("agent:main:chat-42");
    expect(spec.sessionTarget).toBe("session:agent:main:chat-42");
    expect(spec.agentId).toBe("main");
    expect(spec.payload.kind).toBe("agentTurn");
    expect(spec.delivery).toEqual({ mode: "none" });
    expect(spec.name).toBe("Reminder: Follow up with the vendor");
  });

  it("omits an unknown agent and falls back to a plain name", () => {
    const spec = buildReminderJobSpec({
      sessionKey: "agent:main:chat-42",
      messageText: "   ",
      dueAt: NOW.getTime() + 60_000,
      agentId: "  ",
    });
    expect(spec.agentId).toBeUndefined();
    expect(spec.name).toBe("Reminder");
  });
});
