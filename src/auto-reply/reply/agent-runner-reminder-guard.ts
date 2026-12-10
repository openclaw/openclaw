import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { loadCronJobsStore } from "../../cron/store.js";
import { copyReplyPayloadMetadata, isReplyPayloadStatusNotice } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";

const UNSCHEDULED_REMINDER_NOTE =
  "Note: I did not schedule a reminder in this turn, so this will not trigger automatically.";

const NO_REMINDER_CREATED_NOTE =
  "Note: I didn’t create a reminder or automation in this turn. Check whether it already exists before asking me to schedule it.";

const REMINDER_COMMITMENT_PATTERNS: RegExp[] = [
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back)\b/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?remember\s+to\s+(?:(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back)\b|(?:set|create|schedule)\s+(?:a\s+)?reminder\b)/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?remember\b[^.!?]{0,160}?(?:\s+and(?:\s+then)?|,\s*(?:(?:and\s+)?then)?)\s+(?:(?:i\s*['’]?ll|i will|will)\s+)?(?:make sure to\s+)?(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back|(?:set|create|schedule)\s+(?:a\s+)?reminder)\b/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:set|create|schedule)\s+(?:a\s+)?reminder\b/i,
];

// Match only a standalone confirmation, optionally followed by a simple day/time.
// Do not strip arbitrary trailing prose: a condition or quotation changes the claim.
const SIMPLE_REMINDER_TIME =
  / (?:for|on|at)(?:(?: at)? (?:\d{1,2}(?::\d{2})?(?: ?[ap]m)?|today|tomorrow|tonight|noon|midnight|morning|afternoon|evening|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)){1,3}$/;
const DIRECT_REMINDER_CONFIRMATIONS = [
  /^(?:done[!.,]? )?i(?:['’]ve| have)? (?:(?:already|just|now) )?(?:set(?: up)?|created|scheduled|added) (?:a|an|the|your) (?:(?:daily|weekly|monthly|recurring) )?(?:reminder|automation|cron job|scheduled job)s?$/,
  /^(?:(?:your|the) reminder (?:is|has been) (?:set|scheduled|created)|done[!.,]? (?:(?:your|the) )?reminder (?:is )?set)$/,
];

function resolveReminderNote(text: string, checkCompletion: boolean): string | undefined {
  const normalized = normalizeLowercaseStringOrEmpty(text).trim();
  if (
    !normalized ||
    normalized.includes(UNSCHEDULED_REMINDER_NOTE.toLowerCase()) ||
    normalized.includes(NO_REMINDER_CREATED_NOTE.toLowerCase())
  ) {
    return undefined;
  }
  if (REMINDER_COMMITMENT_PATTERNS.some((pattern) => pattern.test(text))) {
    return UNSCHEDULED_REMINDER_NOTE;
  }
  if (checkCompletion) {
    const claim = normalized.replace(/[.!]$/, "").replace(SIMPLE_REMINDER_TIME, "");
    if (DIRECT_REMINDER_CONFIRMATIONS.some((pattern) => pattern.test(claim))) {
      return NO_REMINDER_CREATED_NOTE;
    }
  }
  return undefined;
}

export function hasUnbackedReminderCommitment(text: string, checkCompletion = false): boolean {
  return resolveReminderNote(text, checkCompletion) !== undefined;
}

/**
 * Returns true when the cron store has at least one enabled job that shares the
 * current session key. Used to suppress the "no reminder scheduled" guard note
 * when an existing cron (created in a prior turn) already covers the commitment.
 * An unknown result leaves the original future-promise policy to the caller.
 */
export async function hasSessionRelatedCronJobs(
  sessionKey: string | undefined,
): Promise<boolean | undefined> {
  if (!sessionKey) {
    return undefined;
  }
  try {
    const store = await loadCronJobsStore();
    return store.jobs.some((job) => job.enabled && job.sessionKey === sessionKey);
  } catch {
    // An unreadable store is not proof that this session has no saved reminder.
    return undefined;
  }
}

/** Appends the unscheduled-reminder note to the first payload that needs it. */
export function appendUnscheduledReminderNote(
  payloads: ReplyPayload[],
  checkCompletion = false,
): ReplyPayload[] {
  let appended = false;
  return payloads.map((payload) => {
    if (
      appended ||
      payload.isError ||
      isReplyPayloadStatusNotice(payload) ||
      payload.text === undefined
    ) {
      return payload;
    }
    const note = resolveReminderNote(payload.text, checkCompletion);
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
