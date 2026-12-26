import type { FailoverReason } from "../../agents/failover/signal.js";
import { wrapPromptDataBlock } from "../../agents/sanitize-for-prompt.js";
import { SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { CronFailureNotificationDelivery, CronJob } from "../types.js";

const REPAIR_DEFINITION_MAX_CHARS = 6_000;
const REPAIR_ERROR_MAX_CHARS = 1_000;

export function formatCronFailureAlertDeliveryNote(
  label: string,
  delivery: CronFailureNotificationDelivery,
): string {
  const status = `${label}: ${delivery.status}.`;
  if (delivery.status !== "not-delivered" || !delivery.error?.trim()) {
    return status;
  }
  const detail = wrapPromptDataBlock({
    label: "Failure alert delivery error",
    text: formatErrorMessage(delivery.error),
    maxChars: REPAIR_ERROR_MAX_CHARS,
    maxEscapedChars: REPAIR_ERROR_MAX_CHARS,
    truncationMarker: " [truncated]",
  });
  return detail ? `${status}\n${detail}` : status;
}

export function buildCronFailureRepairBrief(params: {
  job: CronJob;
  consecutiveErrors: number;
  error?: string;
  errorReason?: FailoverReason;
  runAtMs: number;
  previousFailureAlert?: CronFailureNotificationDelivery;
  terminal?: boolean;
  checkIds?: string[];
}): string {
  const { job } = params;
  const error = [params.errorReason ? `cause: ${params.errorReason}` : "", params.error?.trim()]
    .filter(Boolean)
    .join("\n");
  const definition = JSON.stringify(
    {
      schedule: job.schedule,
      sessionTarget: job.sessionTarget,
      ...(job.trigger ? { trigger: job.trigger } : {}),
      payload: job.payload,
    },
    null,
    1,
  );
  return [
    `Automation repair request from the scheduler, not a user message. Do not relay it; follow the steps below.`,
    params.checkIds
      ? `An automation (id ${job.id}), created in this conversation, completed with broken checks at ${new Date(params.runAtMs).toISOString()}. ${params.terminal ? "It will not run again. " : ""}Preserve completed work and checkpoints. Only the broken checks need repair.`
      : params.terminal
        ? `A one-time automation (id ${job.id}), created in this conversation, failed and will not run again (now disabled). The user was not alerted; you are their notice.`
        : `An automation (id ${job.id}), created in this conversation, failed${params.consecutiveErrors > 1 ? ` ${params.consecutiveErrors} runs in a row` : ""}. Last run started ${new Date(params.runAtMs).toISOString()}. The user was not alerted.`,
    ...(params.previousFailureAlert
      ? [
          formatCronFailureAlertDeliveryNote(
            "Previous failure notification outcome",
            params.previousFailureAlert,
          ),
        ]
      : []),
    wrapPromptDataBlock({ label: "Automation name", text: job.name, maxChars: 200 }),
    wrapPromptDataBlock({
      label: "Job definition",
      text: definition,
      maxChars: REPAIR_DEFINITION_MAX_CHARS,
      truncationMarker: " [truncated]",
    }),
    ...(params.checkIds
      ? [wrapPromptDataBlock({ label: "Broken checks", text: params.checkIds.join(", ") })]
      : []),
    wrapPromptDataBlock({
      label: "Last error",
      text: error || "No error text recorded.",
      maxChars: REPAIR_ERROR_MAX_CHARS,
      truncationMarker: " [truncated]",
    }),
    "",
    "Diagnose the failure, then do exactly one:",
    ...(params.terminal
      ? [
          `1. If its work is still needed, do that work now or add a new automation; the failed one stays disabled, so do not update it. To resume this conversation later, use automations add with an at schedule, payload {kind:"agentTurn",message:"instructions for your next turn"}, and sessionTarget ${JSON.stringify(`session:${job.owner?.sessionKey?.trim()}`)}.`,
          `2. If the work is no longer needed, reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.`,
          "3. Otherwise, ask the user for what you need to continue.",
        ]
      : [
          `1. Transient (provider outage, network, rate limit, or temporary upstream error): change nothing and reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.`,
          `2. Fixable: fix the cause, either the job itself with automations update jobId ${JSON.stringify(job.id)} (for a script, run its commands with exec first to check what they return) or a workspace file it follows. Then reply with exactly ${SILENT_REPLY_TOKEN}.${params.checkIds ? "" : " The user is not told; if the next run fails too, the scheduler alerts them."}`,
          "3. Otherwise: tell the user in one or two plain sentences what is broken and exactly what you need from them. Do not paste the raw error.",
          "This is the only repair request for this failure streak.",
        ]),
    `${SILENT_REPLY_TOKEN} discards anything written this turn that was not sent, so send confirmations before ending silently.`,
  ].join("\n");
}
