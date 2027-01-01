import type { CronJob, CronJobCreate, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import type { GatewayClient } from "./types.js";

const CREATE_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "displayName",
  "description",
  "enabled",
  "agentId",
  "owner",
  "schedule",
  "sessionTarget",
  "sessionKey",
  "wakeMode",
  "payload",
  "delivery",
  "deleteAfterRun",
]);
const EDIT_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "displayName",
  "description",
  "enabled",
  "schedule",
  "payload",
]);
const PAYLOAD_FIELDS: ReadonlySet<string> = new Set(["kind", "message", "toolsAllow"]);

const REMINDER_RULE =
  "In a chat that belongs to someone else you can only set one-time reminders. " +
  'Use schedule.kind "at", payload.kind "agentTurn" with just a message and toolsAllow: [], ' +
  "and no other options. The reminder is posted in this chat. " +
  "For anything else, ask in your own chat with the agent or use the Automations page.";

function hasOnly(value: object, fields: ReadonlySet<string>) {
  return Object.entries(value).every(([key, field]) => field === undefined || fields.has(key));
}

function isPlainReminder(job: Pick<CronJob, "schedule" | "payload">) {
  const { schedule, payload } = job;
  return schedule.kind === "at" && payload.kind === "agentTurn" && payload.toolsAllow?.length === 0;
}

export function prepareSharedChatReminder(
  job: CronJobCreate,
  client: GatewayClient | null,
): CronJobCreate {
  const route = client?.internal?.agentRuntimeIdentity;
  const { turnSourceChannel: channel, turnSourceTo: to } = route ?? {};
  if (
    !channel ||
    !to ||
    client?.internal?.operatorRunAuthority?.participationCeiling ||
    !isPlainReminder(job) ||
    !hasOnly(job, CREATE_FIELDS) ||
    !hasOnly(job.payload, PAYLOAD_FIELDS) ||
    (job.sessionTarget !== "isolated" && job.sessionTarget !== "current") ||
    (job.sessionKey !== undefined && job.sessionKey !== route?.sessionKey) ||
    (job.delivery && job.delivery.mode !== "announce")
  ) {
    throw new TypeError(REMINDER_RULE);
  }
  return {
    ...job,
    delivery: {
      mode: "announce",
      channel,
      to,
      ...(route?.turnSourceAccountId ? { accountId: route.turnSourceAccountId } : {}),
      ...(route?.turnSourceThreadId !== undefined ? { threadId: route.turnSourceThreadId } : {}),
    },
  };
}

export function assertSharedChatReminderEdit(
  job: CronStoredJob,
  nextJob: CronJob,
  patch: CronJobPatch,
  sessionKey: string | undefined,
): void {
  if (
    job.sourceConversation?.sessionKey === sessionKey &&
    isPlainReminder(job) &&
    (!isPlainReminder(nextJob) ||
      !hasOnly(patch, EDIT_FIELDS) ||
      (patch.payload !== undefined && !hasOnly(patch.payload, PAYLOAD_FIELDS)))
  ) {
    throw new TypeError(REMINDER_RULE);
  }
}
