import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { SILENT_REPLY_TOKEN } from "../../../auto-reply/tokens.js";
import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import {
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../../utils/message-channel.js";
import { wrapPromptDataBlock } from "../../sanitize-for-prompt.js";
import {
  buildSubagentPrivateCompletionInstruction,
  SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
} from "../completion/subagent-completion-instructions.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { isSubagentObligationRetired } from "../registry/subagent-requester-settle-identity.js";
import { getSubagentTerminalReplySummary } from "../registry/subagent-run-payload-facts.js";
import { needsRequesterSettleFindings } from "./subagent-announce.requester-settle-state.js";

const REQUESTER_SETTLE_WAKE_ROUTE_NOTICE_MAX_CHARS = 1_024;
const ROUTE_NOTICE_TRUNCATION = "\n[model-route changes truncated]";
const PENDING_ROSTER_MAX = 5;
const READ_RESULT_TASK_MAX_CHARS = 160;
const READ_RESULT_TASKS_TOTAL_MAX_CHARS = 4_000;

export function buildRequesterSettleWakeMessage(params: {
  findings?: string;
  requireVisibleReply: boolean;
  parentOnly?: boolean;
  yieldedFinalDeliverable?: boolean;
  descendantsUnsettled?: boolean;
  children: readonly SubagentRunRecord[];
  hasRemovedChildren?: boolean;
  pendingMembers?: readonly SubagentRunRecord[];
  requesterIsSubagent?: boolean;
  completionChannel?: string;
  requesterOrigin: DeliveryContext | undefined;
}): string {
  const child = params.children.length === 1 ? params.children[0] : undefined;
  const pauseNotice =
    child?.pauseReason === "sessions_yield" ? child.requesterSettleWake?.pauseNotice : undefined;
  if (child && pauseNotice) {
    return [
      "[Subagent Context] A child is paused awaiting a continuation; this is not a completion.",
      JSON.stringify({
        state: "paused",
        childSessionKey: child.childSessionKey,
        runId: child.runId,
        label: child.label ?? null,
      }),
      child.waitForMessage
        ? `The child will resume only through sessions_send to ${child.childSessionKey} without mode, or with mode "resume"; mode "followup" starts a separate turn and ends this wait. Do not wait for its completion without sending the needed continuation.`
        : `The child asks the question below while its background commands keep running. Answer with sessions_send to ${child.childSessionKey} and mode "resume". A command exit can resume it first, and then that send is refused: send the answer with mode "steer" only if the child is still running. Its completion arrives on its own.`,
      wrapPromptDataBlock({ label: "Acknowledgment", text: pauseNotice.acknowledgment }),
    ].join("\n");
  }
  const deliveredChildren = params.children.filter((entry) => !needsRequesterSettleFindings(entry));
  const routeNotices = [
    ...new Set(
      params.children.flatMap((entry) => {
        const reply = getSubagentTerminalReplySummary(entry);
        return needsRequesterSettleFindings(entry) &&
          reply?.disposition === "visible" &&
          reply.modelRouteChange
          ? [reply.modelRouteChange]
          : [];
      }),
    ),
  ]
    .toSorted()
    .join("\n");
  const modelRouteChange =
    routeNotices.length > REQUESTER_SETTLE_WAKE_ROUTE_NOTICE_MAX_CHARS
      ? `${truncateUtf16Safe(routeNotices, REQUESTER_SETTLE_WAKE_ROUTE_NOTICE_MAX_CHARS - ROUTE_NOTICE_TRUNCATION.length)}${ROUTE_NOTICE_TRUNCATION}`
      : routeNotices;
  const completionChannel = normalizeMessageChannel(params.completionChannel);
  const pending = params.pendingMembers ?? [];
  const pendingNames = pending
    .slice(0, PENDING_ROSTER_MAX)
    .map((member) =>
      truncateUtf16Safe(member.label?.trim() || member.taskName?.trim() || member.runId, 80),
    )
    .concat(
      pending.length > PENDING_ROSTER_MAX ? [`${pending.length - PENDING_ROSTER_MAX} more`] : [],
    );
  const coversOnlyReadResults =
    pending.length === 0 &&
    !params.hasRemovedChildren &&
    deliveredChildren.length === params.children.length;
  return [
    ...(pending.length
      ? [
          `[Subagent Context] These results are ready, but ${pending.length} other subagent(s) from this batch have results pending delivery: ${pendingNames.join("; ")}. Work may already have finished. Each remaining result arrives later as its own completion. Do not repeat delegated work. If the request needs those results before you answer, call sessions_yield to wait for them; otherwise act on the ready results now without reporting the batch as finished.`,
          ...(params.requesterIsSubagent
            ? []
            : [
                `[Subagent Context] If nothing needs the user's attention before the remaining results arrive, reply with exactly ${SILENT_REPLY_TOKEN}: this turn ends quietly and each remaining result wakes this session again.`,
              ]),
        ]
      : [
          params.descendantsUnsettled
            ? "[Subagent Context] Every subagent in this batch has ended, but a descendant result below it was still undelivered when waiting stopped; a child that later receives it may report again in a separate completion."
            : describeSettledBatch(params.children),
          "[Subagent Context] Do not keep waiting or call sessions_yield again for this batch; no further completion events will arrive for it. Other batches may still be running.",
        ]),
    ...(params.parentOnly ? [] : [`[Subagent Context] ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION}`]),
    params.parentOnly
      ? `[Subagent Context] ${buildSubagentPrivateCompletionInstruction(params.requesterOrigin)}`
      : params.yieldedFinalDeliverable
        ? "[Subagent Context] Child results are internal input, not a message from the user. Write your answer to the user of the original conversation, addressed to them directly, under that conversation's normal reply rules: if replies there must go through the message tool, send your answer with it. Continue any unfinished work, and avoid repeating an update already delivered."
        : params.requireVisibleReply
          ? "[Subagent Context] Child completion delivery is internal; the original user request still requires your visible final answer only after the requested outcome is complete or genuinely blocked."
          : `[Subagent Context] Review the settled results and continue any unfinished work. ${
              coversOnlyReadResults
                ? "Assume the user has seen only your replies, not these results. This turn covers only the results listed below: check the request each one was for, and if it is still unanswered, answer it now, covering every such request. Leave every other request alone, even if its result is in: another turn answers it, or it was stopped. "
                : ""
            }Avoid repeating a consolidated final answer that was already delivered.`,
    ...(modelRouteChange
      ? [
          modelRouteChange,
          !completionChannel || !isDeliverableMessageChannel(completionChannel)
            ? "[Subagent Context] Preserve this runtime-authored model-route change notice in your final answer."
            : "[Subagent Context] Keep this runtime-authored model-route change notice internal on this shared surface.",
        ]
      : []),
    "",
    ...(coversOnlyReadResults
      ? [describeReadResults(deliveredChildren)]
      : deliveredChildren.length
        ? [
            `Already delivered child results (not repeated): ${deliveredChildren
              .map((entry) => entry.runId)
              .toSorted()
              .join(", ")}.`,
          ]
        : []),
    params.findings ??
      "(each child result was announced individually in earlier completion events)",
  ].join("\n");
}

function describeReadResults(children: readonly SubagentRunRecord[]): string {
  const taskMaxChars = Math.min(
    READ_RESULT_TASK_MAX_CHARS,
    Math.floor(READ_RESULT_TASKS_TOTAL_MAX_CHARS / Math.max(1, children.length)),
  );
  return wrapPromptDataBlock({
    label: "Already delivered child results (not repeated), by run ID and task",
    text: children
      .toSorted((left, right) => left.runId.localeCompare(right.runId))
      .map((entry) => {
        const name = entry.label?.trim() || entry.taskName?.trim();
        const task = [name, entry.task].filter(Boolean).join(": ").replace(/\s+/g, " ").trim();
        return `- ${entry.taskRunId ?? entry.runId}: ${truncateUtf16Safe(task, taskMaxChars)}`;
      })
      .join("\n"),
  });
}

export function describeChildrenEndedWithoutResult(labels: readonly string[]): string {
  return `ended without a result: ${labels.length} stopped, killed, or deleted before finishing (${labels.join("; ")})`;
}

function describeSettledBatch(children: readonly SubagentRunRecord[]): string {
  if (children.length === 0 || !children.every(isSubagentObligationRetired)) {
    return "[Subagent Context] Every subagent in this batch has now settled, including its descendants.";
  }
  const labels = children.map(
    (child) => child.label?.trim() || child.taskName?.trim() || child.task.trim() || child.runId,
  );
  return `[Subagent Context] Every child in this batch ${describeChildrenEndedWithoutResult(labels)}.`;
}
