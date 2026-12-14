import type { CronAddParams } from "../../../../packages/gateway-protocol/src/schema/cron.types.js";

/** Reminder text quoted from a message stays readable without flooding the job payload. */
export const REMINDER_QUOTE_MAX_CHARS = 600;
/** A reminder is a one-shot job; the name is what the Automations list shows. */
export const REMINDER_NAME_MAX_CHARS = 80;

export const REMINDER_PRESETS = ["in10m", "in1h", "tomorrow9"] as const;
export type ReminderPreset = (typeof REMINDER_PRESETS)[number];

const TEN_MINUTES_MS = 10 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

/** Tomorrow 09:00 in the reader's own timezone, not the gateway's. */
function tomorrowMorning(now: Date): Date {
  const due = new Date(now);
  due.setDate(due.getDate() + 1);
  due.setHours(9, 0, 0, 0);
  return due;
}

/** Returns epoch milliseconds for a preset, or null when the clock cannot produce one. */
export function reminderPresetDueAt(preset: ReminderPreset, now: Date): number | null {
  switch (preset) {
    case "in10m":
      return now.getTime() + TEN_MINUTES_MS;
    case "in1h":
      return now.getTime() + ONE_HOUR_MS;
    case "tomorrow9": {
      const due = tomorrowMorning(now);
      return Number.isFinite(due.getTime()) ? due.getTime() : null;
    }
    default:
      return null;
  }
}

/** `datetime-local` input value (`YYYY-MM-DDTHH:mm`) read as the reader's local time. */
export function parseReminderDateTimeLocal(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const due = new Date(trimmed);
  const time = due.getTime();
  return Number.isFinite(time) ? time : null;
}

/**
 * The jobs schema only accepts a future `at` string; a reminder for a time that
 * already passed would either fire instantly or be rejected, so callers get null.
 */
export function resolveReminderDueAt(input: {
  preset?: ReminderPreset;
  dateTimeLocal?: string;
  now: Date;
}): number | null {
  const due =
    input.dateTimeLocal !== undefined
      ? parseReminderDateTimeLocal(input.dateTimeLocal)
      : input.preset
        ? reminderPresetDueAt(input.preset, input.now)
        : null;
  if (due === null || due <= input.now.getTime()) {
    return null;
  }
  return due;
}

/** Single-line preview used in the job name and the confirmation toast. */
export function reminderMessageSummary(
  messageText: string,
  limit = REMINDER_NAME_MAX_CHARS,
): string {
  const compact = messageText.replace(/\s+/g, " ").trim();
  if (compact.length <= limit) {
    return compact;
  }
  return `${compact.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function quotedMessage(messageText: string): string {
  const compact = messageText.trim();
  const quote =
    compact.length <= REMINDER_QUOTE_MAX_CHARS
      ? compact
      : `${compact.slice(0, REMINDER_QUOTE_MAX_CHARS).trimEnd()}…`;
  return quote
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

export function reminderJobMessage(input: {
  messageText: string;
  note?: string;
  dueAt: number;
  sessionKey: string;
  timezone?: string;
}): string {
  const due = new Date(input.dueAt);
  const dueLabel = Number.isFinite(due.getTime()) ? due.toISOString() : "the scheduled time";
  const note = input.note?.trim();
  return [
    "Remind me about a message from earlier in this conversation.",
    `Scheduled for ${dueLabel}.`,
    "",
    "The message:",
    quotedMessage(input.messageText),
    ...(note ? ["", `What I wanted to remember: ${note}`] : []),
    "",
    "Post the reminder in this conversation now. Quote the message briefly, restate why it was saved, and stop. Do not start unrelated work.",
  ].join("\n");
}

export type ReminderJobSpecInput = {
  sessionKey: string;
  messageText: string;
  dueAt: number;
  note?: string;
  agentId?: string | null;
};

/**
 * One-shot reminder job. It targets the originating conversation so the reminder
 * lands where the message lives instead of in an isolated side session.
 */
export function buildReminderJobSpec(input: ReminderJobSpecInput): CronAddParams {
  const summary = reminderMessageSummary(input.messageText);
  const agentId = input.agentId?.trim();
  return {
    name: summary ? `Reminder: ${summary}` : "Reminder",
    enabled: true,
    deleteAfterRun: true,
    ...(agentId ? { agentId } : {}),
    sessionKey: input.sessionKey,
    sessionTarget: `session:${input.sessionKey}`,
    wakeMode: "now",
    schedule: { kind: "at", at: new Date(input.dueAt).toISOString() },
    payload: {
      kind: "agentTurn",
      message: reminderJobMessage(input),
    },
    delivery: { mode: "none" },
  };
}
