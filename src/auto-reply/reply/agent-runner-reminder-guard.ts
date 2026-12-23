import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { loadCronJobsStore } from "../../cron/store.js";
import { copyReplyPayloadMetadata, isReplyPayloadStatusNotice } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";

const UNSCHEDULED_REMINDER_NOTE = "Note: This reply won’t trigger a reminder on its own.";

const NO_REMINDER_CREATED_NOTE =
  "Note: OpenClaw didn’t create a new reminder or automation. Check whether one already exists before scheduling another.";

// Existing replies can already carry either legacy note. Don’t append a second one.
const REMINDER_NOTES = [
  UNSCHEDULED_REMINDER_NOTE,
  NO_REMINDER_CREATED_NOTE,
  "Note: I did not schedule a reminder in this turn, so this will not trigger automatically.",
  "Note: I didn’t create a reminder or automation in this turn. Check whether it already exists before asking me to schedule it.",
].map((note) => note.toLowerCase());

const REMINDER_COMMITMENT_PATTERNS: RegExp[] = [
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back)\b/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?remember\s+to\s+(?:(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back)\b|(?:set|create|schedule)\s+(?:a\s+)?reminder\b)/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:make sure to\s+)?remember\b[^.!?]{0,160}?(?:\s+and(?:\s+then)?|,\s*(?:(?:and\s+)?then)?)\s+(?:(?:i\s*['’]?ll|i will|will)\s+)?(?:make sure to\s+)?(?:remind|ping|follow up|follow-up|check (?:back|on)|circle back|(?:set|create|schedule)\s+(?:a\s+)?reminder)\b/i,
  /\b(?:i\s*['’]?ll|i will)\s+(?:set|create|schedule)\s+(?:a\s+)?reminder\b/i,
];

const SIMPLE_REMINDER_TIME =
  / (?:for|on|at)(?:(?: at)? (?:\d{1,2}(?::\d{2})?(?: ?[ap]m)?|today|tomorrow|tonight|noon|midnight|morning|afternoon|evening|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)){1,3}$/;
const DIRECT_REMINDER_CONFIRMATIONS = [
  /^(?:done[!.,]? )?i(?:['’]ve| have)? (?:(?:already|just|now) )?(?:set(?: up)?|created|scheduled|added) (?:a|an|the|your) (?:(?:daily|weekly|monthly|recurring) )?(?:reminder|automation|cron job|scheduled job)s?$/,
  /^(?:(?:your|the) reminder (?:is|has been) (?:set|scheduled|created)|done[!.,]? (?:(?:your|the) )?reminder (?:is )?set)$/,
];

function resolveReminderNote(text: string, checkCompletion: boolean): string | undefined {
  const normalized = normalizeLowercaseStringOrEmpty(text).trim();
  if (!normalized || REMINDER_NOTES.some((note) => normalized.includes(note))) {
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

async function hasSessionRelatedCronJobs(
  sessionKey: string | undefined,
): Promise<boolean | undefined> {
  if (!sessionKey) {
    return undefined;
  }
  try {
    const store = await loadCronJobsStore();
    return store.jobs.some((job) => job.enabled && job.sessionKey === sessionKey);
  } catch {
    return undefined;
  }
}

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

export async function guardReminderClaims(
  replyPayloads: ReplyPayload[],
  sessionKey: string | undefined,
  runResult: EmbeddedAgentRunResult,
  fallbackUsed: boolean,
): Promise<ReplyPayload[]> {
  const checkCompletion =
    !fallbackUsed &&
    runResult.meta?.executionTrace?.fallbackUsed !== true &&
    runResult.meta?.agentMeta?.agentHarnessId === OPENCLAW_AGENT_RUNTIME_ID &&
    runResult.successfulCronAdds === 0 &&
    (runResult.meta.toolSummary === undefined || runResult.meta.toolSummary.calls === 0);
  if (
    (runResult.successfulCronAdds ?? 0) === 0 &&
    replyPayloads.some(
      (payload) =>
        !payload.isError &&
        !isReplyPayloadStatusNotice(payload) &&
        typeof payload.text === "string" &&
        hasUnbackedReminderCommitment(payload.text, checkCompletion),
    )
  ) {
    const covered = await hasSessionRelatedCronJobs(sessionKey);
    if (!covered) {
      return appendUnscheduledReminderNote(replyPayloads, checkCompletion && covered === false);
    }
  }
  return replyPayloads;
}
