import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { isSessionDeliveryGenerationRevokedError } from "../../../config/sessions/session-delivery-generation.js";
import { matchesSessionGeneration } from "../../../config/sessions/session-delivery-generation.types.js";
import { isRestartResumeEntryOutOfScope } from "../../../config/sessions/session-restart-resume-scope.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../../config/sessions/transcript-lease.js";
import { sameSessionTranscriptStorePath } from "../../../config/sessions/transcript-store-identity.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../../process/gateway-work-admission.js";
import { chatRef, type ChatRef } from "../../../sessions/chat-ref.js";
import type { OwedResult } from "../../../sessions/owed.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../../utils/message-channel.js";
import { wrapPromptDataBlock } from "../../sanitize-for-prompt.js";
import { loadRequesterSessionEntry } from "../announce/subagent-announce-delivery.runtime.js";
import { readSubagentRunFinalAnswerEvidence } from "../announce/subagent-announce-output.js";
import { saveResultAndWake } from "../result.js";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import { watchdogWorkFor } from "./subagent-delivery-state.js";
import { persistWatchdogDecision } from "./subagent-registry-completion-runtime.js";
import { SESSION_DELIVERY_DEADLINE_MS } from "./subagent-registry-helpers.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForChildSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { compareSubagentRunGeneration, isSameSubagentRunOwner } from "./subagent-run-generation.js";
function permitsLateExecCompletion(entry: SubagentRunRecord): boolean {
  return (
    entry.completionTarget === "parent" &&
    entry.watchdogStopped === true &&
    entry.cleanup === "keep" &&
    (entry.execution.outcome === undefined || entry.execution.outcome.status === "error") &&
    !isSubagentCompletionCancelled(entry) &&
    entry.suppressAnnounceReason === undefined &&
    ![...getSubagentRunsForChildSession(entry.childSessionKey, entry.childAgentId)].some(
      (candidate) => compareSubagentRunGeneration(candidate, entry) > 0,
    )
  );
}

const lateReportMessage = (entry: SubagentRunRecord, report: string) =>
  [
    "[Subagent Context] The same task completed after the earlier failure. Review the corrected result below; this is not a new assignment. Keep the result in this parent session. If the current conversation is the OpenClaw chat and your permitted message tool can reply to it, report the reviewed outcome with a final reply to the current chat, without a channel or target. Do not send this correction elsewhere.",
    wrapPromptDataBlock({ label: "Task", text: entry.task }),
    wrapPromptDataBlock({ label: "Report", text: report }),
  ].join("\n");

/** The corrected result for the parent, or nothing once that parent chat is gone. */
async function lateSubagentResult(
  entry: SubagentRunRecord,
  continuationRunId: string,
  answer: { message: string; turnTainted?: true },
): Promise<OwedResult | undefined> {
  const parent = await loadRequesterSessionEntry(entry.requesterSessionKey, entry.requesterAgentId);
  if (
    !parent.entry ||
    !parent.agentId ||
    !parent.storePath ||
    !matchesCorrectionRequester(entry, parent.entry, parent.physicalStorePath ?? parent.storePath)
  ) {
    return undefined;
  }
  return {
    id: `subagent:${entry.runId}:late:${continuationRunId}`,
    to: chatRef({
      agentId: parent.agentId,
      storePath: parent.storePath,
      sessionKey: parent.canonicalKey,
    }),
    kind: "exec",
    text: answer.message,
    originFacts: {
      operatorSource: entry.requesterOperatorSource,
      sourcePolicy: entry.requesterSourcePolicy,
      subagent: {
        runId: continuationRunId,
        childSessionKey: entry.childSessionKey,
        label: truncateUtf16Safe(entry.label || entry.task || "task", 80),
        deliveryContext: { channel: INTERNAL_MESSAGE_CHANNEL },
        private: true,
        turnTainted: answer.turnTainted,
      },
    },
  };
}

async function updateLateExecCompletion(
  observed: SubagentRunRecord,
  update: (entry: SubagentRunRecord) => SubagentRunRecord["lateExecCompletion"],
  assertCurrent: () => void,
) {
  const context = captureOpenClawStateWorkerContext();
  return mutateSubagentRuns(
    [observed.runId],
    (rows) => {
      const current = rows.get(observed.runId);
      if (!current || !isSameSubagentRunOwner(current, observed)) {
        return { value: undefined };
      }
      const next = update(current);
      if (!next || next === current.lateExecCompletion) {
        return { value: current };
      }
      const draft = { ...current, lateExecCompletion: next };
      return { value: draft, postimages: new Map([[current.runId, draft]]) };
    },
    { runs: subagentRuns, context, assertCurrent },
  );
}

type Correction = NonNullable<SubagentRunRecord["lateExecCompletion"]>;

function continuationRunIds(correction: Correction | undefined) {
  return correction ? [...(correction.previousRunIds ?? []), correction.runId] : [];
}

export async function bindLateExecCompletion(params: {
  sourceRunId: string;
  continuationRunId: string;
  child: ChatRef;
  assertCurrent: () => void;
}): Promise<(() => Promise<void>) | undefined> {
  const { child, continuationRunId, sourceRunId } = params;
  const sources = [...getSubagentRunsForChildSession(child.sessionKey, child.agentId)].filter(
    (entry) =>
      [entry.runId, ...continuationRunIds(entry.lateExecCompletion)].includes(sourceRunId) ||
      watchdogWorkFor(entry).links.has(sourceRunId),
  );
  const source = sources.length === 1 ? sources[0] : undefined;
  const identity = source?.childSessionIdentity;
  if (!source || !identity?.sessionId) {
    return undefined;
  }
  const work = watchdogWorkFor(source);
  const marker = source.watchdogStopped ? undefined : work.marker;
  if (!marker && !permitsLateExecCompletion(source)) {
    return undefined;
  }

  const context = captureOpenClawStateWorkerContext();
  const startedAt = Date.now();
  const current = () => getCurrentSubagentRunOwner(subagentRuns, source);
  const deadline = () => (current()?.execution.endedAt ?? startedAt) + SESSION_DELIVERY_DEADLINE_MS;
  const retrying = createDeferredCore<true>();
  let assertChild: (() => void) | undefined = params.assertCurrent;
  const defer = () => {
    assertChild?.();
    assertChild = undefined;
    retrying.resolve(true);
  };
  const isCurrent = () => {
    assertChild?.();
    const entry = current();
    return Boolean(entry && permitsLateExecCompletion(entry) && !entry.lateExecCompletion?.settled);
  };

  let saved = false;
  const persist = (stage: "link" | "capture") =>
    persistWatchdogDecision({
      runId: source.runId,
      runs: subagentRuns,
      context,
      isCurrent,
      deadline,
      write: async () => {
        let lease: TranscriptLease | undefined;
        const assertCurrent = () => {
          lease?.assertCurrent();
          if (!isCurrent() || Date.now() >= deadline()) {
            throw new Error("Late completion is no longer current");
          }
        };
        try {
          lease = await acquireTranscriptLease(child, identity);
          assertCurrent();
          if (stage === "capture" && !saved) {
            const entry = current()!;
            if (!continuationRunIds(entry.lateExecCompletion).includes(continuationRunId)) {
              return undefined;
            }
            const answer = await readSubagentRunFinalAnswerEvidence({
              ...source,
              runId: continuationRunId,
            });
            assertCurrent();
            if (!answer?.text) {
              throw new Error("Confirmed late task report is not available yet");
            }
            if (entry.execution.outcome?.status !== "error") {
              throw new Error("Watchdog failure publication is pending");
            }
            const result = await lateSubagentResult(entry, continuationRunId, {
              message: lateReportMessage(entry, answer.text),
              turnTainted: answer.turnTainted,
            });
            assertCurrent();
            if (result) {
              await saveResultAndWake(
                result,
                entry.completionRequesterSessionId ?? "",
                getGatewayContextResolver(entry),
              );
            }
            saved = true;
          }
          return await updateLateExecCompletion(
            source,
            (entry) => {
              const previous = entry.lateExecCompletion;
              const previousRunIds = continuationRunIds(previous);
              const linked = previousRunIds.includes(continuationRunId);
              if (stage === "capture") {
                return linked ? { runId: continuationRunId, settled: true } : undefined;
              }
              if (linked) {
                return previous;
              }
              return {
                runId: continuationRunId,
                ...(previous ? { previousRunIds } : {}),
              };
            },
            assertCurrent,
          );
        } catch (error) {
          if (isSessionDeliveryGenerationRevokedError(error)) {
            return undefined;
          }
          defer();
          throw error;
        } finally {
          lease?.release();
        }
      },
    });

  const linked = runWithGatewayDetachedWorkContinuation(async () => {
    work.links.add(continuationRunId);
    try {
      if (marker) {
        defer();
        await marker;
      }
      return await persist("link");
    } finally {
      work.links.delete(continuationRunId);
    }
  }, "subagents:late-link");
  if (!(await Promise.race([linked, retrying.promise]))) {
    return undefined;
  }
  return async () => {
    const captured = runWithGatewayDetachedWorkContinuation(async () => {
      if (await linked) {
        await persist("capture");
      }
    }, "subagents:late-capture");
    await Promise.race([captured, retrying.promise]);
  };
}

function matchesCorrectionRequester(
  entry: SubagentRunRecord,
  parent: InternalSessionEntry,
  storePath: string,
) {
  return (
    sameSessionTranscriptStorePath(entry.requesterStorePath, storePath) &&
    entry.completionRequesterSessionId !== undefined &&
    parent.archivedAt === undefined &&
    !isRestartResumeEntryOutOfScope(parent) &&
    matchesSessionGeneration(
      {
        sessionId: entry.completionRequesterSessionId,
        lifecycleRevision: entry.completionRequesterLifecycleRevision,
        exact: "transcript",
      },
      parent,
    )
  );
}

/**
 * Sends a report that an older version saved on the helper's row without sending it.
 * Gives up on a linked command that never reported back.
 */
export async function settleLateExecCompletion(observed: SubagentRunRecord): Promise<void> {
  const correction = observed.lateExecCompletion;
  if (!correction || correction.settled) {
    return;
  }
  const { runId, pendingMessage: message, turnTainted } = correction;
  if (message && permitsLateExecCompletion(observed)) {
    const result = await lateSubagentResult(observed, runId, { message, turnTainted });
    if (result) {
      await saveResultAndWake(
        result,
        observed.completionRequesterSessionId ?? "",
        getGatewayContextResolver(observed),
      );
    }
  } else if (
    !message &&
    Date.now() < (observed.execution.endedAt ?? Date.now()) + SESSION_DELIVERY_DEADLINE_MS
  ) {
    return;
  }
  await updateLateExecCompletion(
    observed,
    () => ({ runId, settled: true }),
    () => {},
  );
}
