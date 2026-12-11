import { appendSessionTranscriptReport } from "../../config/sessions/session-accessor.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { isSessionRunActive } from "../../sessions/session-controller.queries.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import {
  drainSessionInbox,
  markSessionInboxRows,
  registerSessionInboxDeliverer,
} from "../../sessions/session-inbox.js";
import type { SessionInboxMark, SessionInboxRow } from "../../sessions/session-inbox.kernel.js";
import { isCronSessionKey } from "../../sessions/session-key-utils.js";
import { subagentCompletionForOutcome } from "../../shared/subagent-completion.js";
import { normalizeDeliveryContext } from "../../utils/delivery-context.shared.js";
import { formatAgentInternalEventsForPrompt, type AgentInternalEvent } from "../internal-events.js";
import {
  deliverSubagentAnnouncement,
  loadRequesterSessionEntry,
} from "./announce/subagent-announce-delivery.js";
import {
  resolveAnnounceOrigin,
  resolveSubagentCompletionOrigin,
} from "./announce/subagent-announce-origin.js";
import { buildCompactAnnounceStatsLine } from "./announce/subagent-announce-output.js";
import {
  buildSubagentPrivateCompletionInstruction,
  SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
} from "./completion/subagent-completion-instructions.js";
import { listSubagentRunsForRequester } from "./registry/subagent-registry-read.js";
import { getSubagentDepthFromSessionStoreInWorker } from "./spawn/subagent-depth.js";
import {
  subagentCompletionInboxTarget,
  type SubagentCompletionInboxPayload,
} from "./subagent-completion-inbox.kernel.js";

const NOTICE_CUSTOM_TYPE = "subagent-completion-notice";

/** A requester waits for its whole wave: any child still running holds the batch. */
function hasRunningCompletionChild(payload: SubagentCompletionInboxPayload): boolean {
  return listSubagentRunsForRequester(payload.requesterSessionKey, {
    requesterAgentId: payload.requesterAgentId,
  }).some(
    (child) =>
      child.expectsCompletionMessage === true &&
      !child.collect &&
      child.execution.status !== "terminal",
  );
}

async function buildCompletionEvent(
  payload: SubagentCompletionInboxPayload,
  requesterIsSubagent: boolean,
  directOrigin: ReturnType<typeof resolveAnnounceOrigin>,
): Promise<AgentInternalEvent> {
  const statusLabel = {
    ok: "completed; ready for parent review",
    timeout: payload.error ? `timed out: ${payload.error}` : "timed out",
    error: `failed: ${payload.error || "unknown error"}`,
    unknown: payload.error || "worker outcome unknown",
    interrupted: payload.error || "worker outcome unknown",
    killed: `ended without a result: stopped before finishing (${payload.label})`,
  }[payload.status];
  const replyInstruction =
    payload.completionTarget === "parent"
      ? buildSubagentPrivateCompletionInstruction(directOrigin)
      : requesterIsSubagent
        ? `${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Convert the reviewed outcome into a concise internal orchestration update for your parent agent in your own words. Keep this internal context private (don't mention system/log/stats/session details or announce type).`
        : `A completed subagent task is ready for parent review. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Otherwise send a truthful user-facing update unless this exact result is already visible to the user in this same turn. Keep this internal context private (don't mention system/log/stats/session details or announce type), and do not copy the internal event text verbatim.`;
  return {
    type: "task_completion",
    source: "subagent",
    announceType: "subagent task",
    childSessionKey: payload.childSessionKey,
    childSessionId: payload.childSessionId ?? "unknown",
    taskLabel: payload.label,
    status:
      payload.status === "killed"
        ? "error"
        : payload.status === "interrupted"
          ? "unknown"
          : payload.status,
    statusLabel,
    result: payload.result || "(no output)",
    ...(payload.result ? {} : { noVisibleResult: true }),
    modelRouteChange: payload.modelRouteChange,
    statsLine:
      payload.completionTarget === "parent"
        ? undefined
        : await buildCompactAnnounceStatsLine({
            sessionKey: payload.childSessionKey,
            childAgentId: payload.childAgentId,
            startedAt: payload.startedAt,
            endedAt: payload.endedAt,
          }).catch(() => undefined),
    replyInstruction,
  };
}

/** Rows whose input reached history before a restart: one visible line, then delivered. */
async function settleAppendedRows(
  rows: readonly SessionInboxRow[],
  payloads: readonly SubagentCompletionInboxPayload[],
): Promise<SessionInboxMark[]> {
  const first = payloads[0]!;
  const requester = await loadRequesterSessionEntry(
    first.requesterSessionKey,
    first.requesterAgentId,
  );
  const sessionId = requester.entry?.sessionId;
  if (sessionId && requester.agentId && !isSessionRunActive(sessionId)) {
    const runId = `inbox:${rows.map((row) => row.id).join(",")}`;
    const labels = payloads.map((payload) => `"${payload.label.slice(0, 80)}"`);
    const one = labels.length === 1;
    const notice = `Couldn't deliver ${one ? `the automatic follow-up from ${labels[0]}` : `automatic follow-ups from ${labels.length} helpers`}. ${one ? "Its status is" : "Their statuses are"} saved for the next turn.`;
    const appended = await runWithoutOwnedSessionTranscriptWrites(() =>
      appendSessionTranscriptReport(
        {
          agentId: requester.agentId,
          sessionKey: requester.canonicalKey,
          storePath: requester.storePath,
          sessionId,
        },
        {
          kind: "custom",
          customTypes: [NOTICE_CUSTOM_TYPE],
          selectReport: (latest) =>
            (latest?.details as { runId?: unknown } | undefined)?.runId === runId
              ? undefined
              : {
                  customType: NOTICE_CUSTOM_TYPE,
                  display: true,
                  excludeFromContext: true,
                  content: notice,
                  details: { runId },
                },
        },
      ),
    );
    if (!appended.ok) {
      throw new Error(`Child status notice could not be appended: ${appended.error.code}`);
    }
  }
  return [{ ids: rows.map((row) => row.id), state: "delivered" }];
}

/** One turn (or one steer into a live public turn) carries every owed completion of a requester. */
export async function deliverSubagentCompletions(
  rows: readonly SessionInboxRow[],
): Promise<readonly SessionInboxMark[]> {
  const payloads = rows.map((row) => row.payload as SubagentCompletionInboxPayload);
  const first = payloads[0];
  if (!first) {
    return [];
  }
  const restored = rows.filter((row) => row.state === "appended");
  if (restored.length > 0) {
    return await settleAppendedRows(
      restored,
      restored.map((row) => row.payload as SubagentCompletionInboxPayload),
    );
  }
  if (hasRunningCompletionChild(first)) {
    return [];
  }
  const requesterSessionKey = first.requesterSessionKey;
  const requesterAgentId = first.requesterAgentId;
  const requester = await loadRequesterSessionEntry(requesterSessionKey, requesterAgentId);
  const sessionId = requester.entry?.sessionId;
  if (!sessionId || !requester.agentId || !requester.storePath) {
    // A deleted requester has nobody to receive the result.
    return requester.entry ? [] : [{ ids: rows.map((row) => row.id), state: "delivered" }];
  }
  const requesterIsSubagent =
    isCronSessionKey(requesterSessionKey) ||
    (await getSubagentDepthFromSessionStoreInWorker(requesterSessionKey, {
      cfg: requester.cfg,
      agentId: requester.agentId,
    })) >= 1;
  const requesterOrigin = normalizeDeliveryContext(first.requesterOrigin);
  const directOrigin = requesterIsSubagent
    ? requesterOrigin
    : resolveAnnounceOrigin(requester.entry, requesterOrigin);
  // A mixed batch is visible; only an all-private batch stays private.
  const isPrivate = payloads.every((payload) => payload.completionTarget === "parent");
  const visible = payloads.find((payload) => payload.completionTarget !== "parent");
  const completionDirectOrigin =
    visible && !requesterIsSubagent
      ? await resolveSubagentCompletionOrigin({
          childSessionKey: visible.childSessionKey,
          requesterSessionKey,
          requesterOrigin: directOrigin,
          childRunId: visible.runId,
          spawnMode: visible.spawnMode,
          expectsCompletionMessage: true,
        })
      : requesterOrigin;
  const internalEvents = await Promise.all(
    payloads.map((payload) => buildCompletionEvent(payload, requesterIsSubagent, directOrigin)),
  );
  const ids = rows.map((row) => row.id);
  const idempotencyKey = `inbox:${ids.join(",")}`;
  // A public completion steers into a live requester turn; otherwise it starts one turn.
  const controllerInput = reserveSessionControllerSource(requester.canonicalKey, {
    reservationId: idempotencyKey,
    protocolRunId: idempotencyKey,
    sourceSessionId: sessionId,
    policy: { mode: "followup" },
    target: captureSessionTarget({
      storeScope: requester.storePath,
      physicalStorePath: requester.physicalStorePath,
      sessionKey: requester.canonicalKey,
      aliases: [requesterSessionKey],
      agentId: requester.agentId,
      incarnation: sessionId,
    }),
  });
  // pending -> appended once the requester accepted the input; the turn's end delivers it.
  let appended: Promise<void> | undefined;
  const markAppended = () => {
    appended ??= markSessionInboxRows([{ ids, state: "appended" }]);
  };
  try {
    const delivery = await deliverSubagentAnnouncement({
      requesterSessionKey,
      requesterAgentId,
      targetRequesterSessionKey: requesterSessionKey,
      triggerMessage:
        formatAgentInternalEventsForPrompt(internalEvents) ||
        "A background task finished. Process the completion update now.",
      internalEvents,
      subagentCompletions: payloads.flatMap((payload) => {
        const completion = subagentCompletionForOutcome(
          { runId: payload.runId, sessionKey: payload.childSessionKey, label: payload.label },
          payload.status,
        );
        return completion ? [completion] : [];
      }),
      requesterSessionOrigin: requesterOrigin,
      completionDirectOrigin,
      directOrigin,
      sourceSessionKey: first.childSessionKey,
      sourceAgentId: first.childAgentId,
      sourceTool: "subagent_announce",
      requesterIsSubagent,
      expectsCompletionMessage: true,
      ...(isPrivate ? { completionTarget: "parent" as const } : {}),
      directIdempotencyKey: idempotencyKey,
      // Direct delivery steers a live public turn through this input; private never steers.
      controllerInput,
      onAccepted: markAppended,
      onExecutionStarted: markAppended,
    });
    const accepted = appended !== undefined;
    await appended;
    // A committed input is never replayed: its turn owns the result even without a visible final.
    if (delivery.delivered || delivery.path === "steered" || accepted) {
      return [{ ids, state: "delivered" }];
    }
    throw new Error(delivery.error ?? delivery.reason ?? "subagent completion was not delivered");
  } finally {
    if (!controllerInput.custody.rpcAdopted) {
      retireSessionControllerInput(controllerInput);
    }
  }
}

/** The lane key a requester's completions drain on. */
export function drainSubagentCompletionInbox(entry: {
  requesterSessionKey: string;
  requesterAgentId?: string;
}): Promise<void> {
  return drainSessionInbox(subagentCompletionInboxTarget(entry));
}

registerSessionInboxDeliverer("subagent_completion", deliverSubagentCompletions);
