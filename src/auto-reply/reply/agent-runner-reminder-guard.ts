import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { loadCronJobsStore } from "../../cron/store.js";
import { copyReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";

const UNSCHEDULED_REMINDER_NOTE =
  "Note: I did not schedule a reminder in this turn, so this will not trigger automatically.";
// A done claim may recap a reminder made earlier or by another tool, so this note
// states only what the run proves: nothing was created in this turn.
const NO_REMINDER_CREATED_NOTE = "Note: no reminder or automation was created in this turn.";

const REMINDER_COMMITMENT_PATTERNS: RegExp[] = [
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back)\b/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?remember\s+to\s+(?:(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back)\b|(?:set|create|schedule)\s+(?:a\s+)?reminder\b)/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?remember\b[^.!?]{0,160}?(?:\s+and(?:\s+then)?|,\s*(?:(?:and\s+)?then)?)\s+(?:(?:i\s*['’]?ll|i will|will)\s+)?(?:make sure to\s+)?(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back|(?:set|create|schedule)\s+(?:a\s+)?reminder)\b/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:set|create|schedule)\s+(?:a\s+)?reminder\b/i,
];

// Claims that the job already exists ("Done, I've set a reminder").
const REMINDER_DONE_CLAIM_PATTERNS: RegExp[] = [
  /\b(?:(?:i\s*['’]?ve|i have)\s+(?:just\s+|now\s+|already\s+)?(?:set(?:\s+up)?|created|scheduled|added)|i\s+(?:created|scheduled|added))\s+(?:(?:a|an|the|your)\s+)?(?!(?:no|any)\b)(?:[\w-]+\s+){0,2}?(?:reminder|automation|cron job|scheduled job)s?\b/i,
  /\b(?:your|the)\s+reminder\s+(?:is|has been)\s+(?:set|scheduled|created)\b/i,
  /\bdone[,!.]?\s+(?:your\s+|the\s+)?reminder\s+(?:is\s+)?set\b/i,
];

/**
 * Returns the guard note for text that promises a reminder/follow-up, or claims
 * one was created, without already carrying a note. Done claims count only when
 * the caller knows the run called no tool.
 */
function resolveReminderGuardNote(text: string, includeDoneClaims: boolean): string | undefined {
  const normalized = normalizeLowercaseStringOrEmpty(text);
  if (
    !normalized.trim() ||
    normalized.includes(normalizeLowercaseStringOrEmpty(UNSCHEDULED_REMINDER_NOTE)) ||
    normalized.includes(normalizeLowercaseStringOrEmpty(NO_REMINDER_CREATED_NOTE))
  ) {
    return undefined;
  }
  if (REMINDER_COMMITMENT_PATTERNS.some((pattern) => pattern.test(text))) {
    return UNSCHEDULED_REMINDER_NOTE;
  }
  if (includeDoneClaims && REMINDER_DONE_CLAIM_PATTERNS.some((pattern) => pattern.test(text))) {
    return NO_REMINDER_CREATED_NOTE;
  }
  return undefined;
}

/** Returns true when text needs a reminder guard note. */
export function hasUnbackedReminderCommitment(text: string, includeDoneClaims = false): boolean {
  return resolveReminderGuardNote(text, includeDoneClaims) !== undefined;
}

/**
 * Returns true when the cron store has at least one enabled job that shares the
 * current session key. Used to suppress the "no reminder scheduled" guard note
 * when an existing cron (created in a prior turn) already covers the commitment.
 */
export async function hasSessionRelatedCronJobs(sessionKey: string | undefined): Promise<boolean> {
  try {
    const store = await loadCronJobsStore();
    return Boolean(
      sessionKey && store.jobs.some((job) => job.enabled && job.sessionKey === sessionKey),
    );
  } catch {
    // If we cannot read the cron store, do not suppress the note.
    return false;
  }
}

/** Appends the reminder guard note to the first payload that needs it. */
export function appendUnscheduledReminderNote(
  payloads: ReplyPayload[],
  includeDoneClaims = false,
): ReplyPayload[] {
  let appended = false;
  return payloads.map((payload) => {
    if (appended || payload.isError || payload.text === undefined) {
      return payload;
    }
    const note = resolveReminderGuardNote(payload.text, includeDoneClaims);
    if (!note) {
      return payload;
    }
    appended = true;
    return copyReplyPayloadMetadata(payload, {
      ...payload,
      text: `${payload.text.trimEnd()}\n\n${note}`,
    });
  });
}
