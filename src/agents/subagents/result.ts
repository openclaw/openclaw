import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe, truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import {
  captureSessionEventTargetForHost,
  setSessionEventTargetProducingRunModel,
} from "../../auto-reply/reply/session-event-target.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import { getRuntimeConfig } from "../../config/config.js";
import { readSessionSubmittedInput } from "../../config/sessions/session-pending-input-source.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import { findTranscriptEvent } from "../../config/sessions/session-transcript-match.js";
import { getActiveDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import { isRunAnswerCollected } from "../../infra/resumed-agent-run-replies.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { owe, type Owed, type OwedResult, type SubagentOrigin } from "../../sessions/owed.js";
import { isCronRunSessionKey, isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { wakeForOwed, type OwedWake } from "../../sessions/wake.js";
import { subagentCompletionForOutcome } from "../../shared/subagent-completion.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import {
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import { captureOwedRequesterTarget } from "../bash-tools.exec-notify.js";
import { sentNothing } from "../embedded-agent-runner/delivery-evidence.js";
import { formatAgentInternalEventsForPrompt } from "../internal-events.js";
import { wrapPromptDataBlock } from "../sanitize-for-prompt.js";
import { resolveSubagentRequesterAgentId } from "../subagent-requester-owner.js";
import { resolveSubagentCompletionOrigin } from "./announce/subagent-announce-origin.js";
import {
  buildCompactAnnounceStatsLine,
  readSubagentRunAnnounceResult,
} from "./announce/subagent-announce-output.js";
import {
  buildSubagentPrivateCompletionInstruction,
  SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
} from "./completion/subagent-completion-instructions.js";
import {
  isSubagentDeliveryClosed,
  resultsBeingRead,
  resultTurnEnds,
} from "./registry/subagent-delivery-state.js";
import {
  subagentCompletionStatus,
  subagentWorkerOutcomeStatus,
} from "./registry/subagent-lifecycle-events.js";
import { describeReadyEndedSubagentCommands } from "./registry/subagent-registry-execution-cleanup.js";
import {
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "./registry/subagent-registry-memory.js";
import { mutateSubagentRuns } from "./registry/subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./registry/subagent-registry-publication.js";
import {
  getLatestLiveSubagentRunByChildSessionKey,
  helpersAwaitedByTurn,
} from "./registry/subagent-registry-read.js";
import { readPauseMessage } from "./registry/subagent-registry-run-pause.js";
import type { SubagentRunRecord } from "./registry/subagent-registry.types.js";
import { hasRequesterTurnYielded } from "./registry/subagent-requester-turn-custody.js";
import { isYieldedSubagentRun } from "./registry/subagent-run-liveness.js";
import { tellRunningAutomation } from "./running-automation.js";

const MAX_RESULT_CHARS = 160_000;

const resultId = (run: SubagentRunRecord) => `subagent:${run.runId}`;
const pauseNoticeId = (run: SubagentRunRecord) => `${resultId(run)}:paused`;

const helperName = (run: SubagentRunRecord) =>
  truncateUtf16Safe(run.label?.trim() || run.taskName?.trim() || run.task.trim() || "task", 80);

type GatewayResolver = ReturnType<typeof getGatewayContextResolver>;

const gatewayOf = (run: SubagentRunRecord): GatewayResolver =>
  getGatewayContextResolver(run) ?? getGatewayContextResolver(subagentRuns);

function replyInstruction(parentSessionKey: string, completedOk: boolean): string {
  if (isSubagentSessionKey(parentSessionKey)) {
    return `${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Convert the reviewed outcome into a concise update for your parent agent in your own words.`;
  }
  const quietEnding = completedOk
    ? ` If they already have the answer and this result changes nothing, reply with exactly ${SILENT_REPLY_TOKEN}.`
    : "";
  return `${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Otherwise tell the user what they need to know in your own words. Speak to them directly, not about them, and use the message tool if replies in this conversation must go through it.${quietEnding}`;
}

function isSilent(run: SubagentRunRecord): boolean {
  return (
    run.completion?.terminalReply?.disposition === "silent" ||
    isSilentReplyText(run.completion?.resultText ?? undefined)
  );
}

async function answerDestination(run: SubagentRunRecord): Promise<DeliveryContext | undefined> {
  return run.completionTarget === "parent" || isSubagentSessionKey(run.requesterSessionKey)
    ? run.requesterOrigin
    : resolveSubagentCompletionOrigin({
        childSessionKey: run.childSessionKey,
        requesterSessionKey: run.requesterSessionKey,
        requesterOrigin: run.requesterOrigin,
        childRunId: run.runId,
        spawnMode: run.spawnMode,
        expectsCompletionMessage: run.expectsCompletionMessage === true,
      });
}

async function statsAndCommands(run: SubagentRunRecord): Promise<string> {
  const stats =
    run.completionTarget === "parent"
      ? undefined
      : await buildCompactAnnounceStatsLine({
          sessionKey: run.childSessionKey,
          childAgentId: run.childAgentId,
          startedAt: run.execution.startedAt,
          endedAt: run.execution.endedAt,
        });
  const commands = describeReadyEndedSubagentCommands(run);
  return [stats, commands && wrapPromptDataBlock({ label: "Commands left behind", text: commands })]
    .filter(Boolean)
    .join("\n\n");
}

async function resultText(
  run: SubagentRunRecord,
  reply: string | undefined,
  destination: DeliveryContext | undefined,
): Promise<string> {
  const status = subagentWorkerOutcomeStatus(run.endedReason, run.execution.outcome);
  const modelRouteChange =
    run.completion?.terminalReply?.disposition === "visible"
      ? run.completion.terminalReply.modelRouteChange
      : undefined;
  const routeInstruction = !modelRouteChange
    ? ""
    : isDeliverableMessageChannel(normalizeMessageChannel(destination?.channel) ?? "")
      ? " Keep the model-route change notice internal on this shared surface."
      : " Preserve the model-route change notice in your update.";
  const error = run.execution.outcome?.error;
  return formatAgentInternalEventsForPrompt([
    {
      type: "task_completion",
      source: "subagent",
      announceType: "subagent task",
      childSessionKey: run.childSessionKey,
      childSessionId: run.childSessionIdentity?.sessionId,
      taskLabel: helperName(run),
      status: status === "killed" || status === "interrupted" ? "error" : status,
      statusLabel: status === "ok" ? "completed" : [status, error].filter(Boolean).join(": "),
      result: truncateWithMarker(reply || "(no output)", MAX_RESULT_CHARS, {
        marker: `\n[result cut; read the rest with sessions_history sessionKey=${JSON.stringify(run.childSessionKey)}]`,
        reserve: 0,
        trimEnd: true,
      }),
      modelRouteChange,
      statsLine: await statsAndCommands(run),
      replyInstruction:
        run.completionTarget === "parent"
          ? buildSubagentPrivateCompletionInstruction(destination)
          : `${replyInstruction(run.requesterSessionKey, status === "ok")}${routeInstruction}`,
    },
  ]);
}

async function checkRequester(
  { to, originFacts }: Owed,
  resolveGateway: GatewayResolver,
  helper: SubagentRunRecord | undefined,
) {
  if (originFacts?.operatorSource) {
    const held =
      helper && asOptionalRecord(originFacts.operatorSource)?.kind === "unavailable"
        ? subagentRuns.getRequesterAuthority(helper)
        : undefined;
    return captureOwedRequesterTarget(to, originFacts, resolveGateway?.(), () => {}, held);
  }
  const target = await captureSessionEventTargetForHost(to.agentId, to.sessionKey, {
    restored: {
      policy: originFacts?.sourcePolicy,
      neverSignedIn: true,
      subagent: originFacts?.subagent,
    },
  });
  bindGatewayContextResolver(target, resolveGateway);
  return { target };
}

async function admitRequester(owed: Owed, resolveGateway: GatewayResolver) {
  const helper = subagentRuns.get(owed.originFacts?.subagent?.runId ?? "");
  const admitted = await checkRequester(owed, resolveGateway, helper);
  if (helper) {
    const model = subagentRuns.getProducingRunModel(helper);
    setSessionEventTargetProducingRunModel(admitted.target, model);
  }
  return admitted;
}

const waitingResults = new Map<string, Set<ReturnType<typeof wakeForOwed>>>();

/** Every wake for a helper's result starts here, so that Stop can take the result back. */
export function wakeForResultOf(runId: string, wake: OwedWake) {
  const receipt = wakeForOwed(wake);
  const receipts = waitingResults.get(runId) ?? new Set();
  waitingResults.set(runId, receipts.add(receipt));
  void receipt.settled.then(() => {
    receipts.delete(receipt);
    if (receipts.size === 0) {
      waitingResults.delete(runId);
    }
  });
  withdrawIfDropped(runId);
  return receipt;
}

export function withdrawSubagentResult(runId: string): void {
  for (const receipt of waitingResults.get(runId) ?? []) {
    receipt.withdraw();
  }
}

function withdrawIfDropped(runId: string): void {
  if (!resultsBeingRead.has(runId) && isSubagentDeliveryClosed(subagentRuns.get(runId))) {
    withdrawSubagentResult(runId);
  }
}
subscribeSubagentRunChanges("projection", () => {
  for (const runId of waitingResults.keys()) {
    withdrawIfDropped(runId);
  }
});

function pausedTurnOf(helperRunId: string): string | undefined {
  const helper = subagentRuns.get(helperRunId);
  return helper && hasRequesterTurnYielded(helper) ? helper.requesterTurnRunId : undefined;
}

const parentRunOf = ({ to }: Owed) =>
  getLatestLiveSubagentRunByChildSessionKey(to.sessionKey, undefined, to.agentId);

function resumedTurnRunId(owed: Owed, helperRunId: string): string | undefined {
  const parent = parentRunOf(owed);
  if (parent && isYieldedSubagentRun(parent)) {
    return parent.runId;
  }
  const turnRunId = pausedTurnOf(helperRunId);
  return turnRunId &&
    helpersAwaitedByTurn(turnRunId).every(
      ({ runId }) =>
        runId === helperRunId || waitingResults.has(runId) || resultsBeingRead.has(runId),
    )
    ? turnRunId
    : undefined;
}

const staysPrivate = (subagent: SubagentOrigin) =>
  subagent.private === true && !pausedTurnOf(subagent.runId);

const isCollected = (subagent: SubagentOrigin) =>
  isRunAnswerCollected(pausedTurnOf(subagent.runId));

/** The turn that reads the result, live and after a restart. */
export function wakeForSubagentResult(
  owed: Owed,
  subagent: SubagentOrigin,
  parentSessionId: string,
  resolveGateway: GatewayResolver,
): OwedWake {
  const completion = subagentCompletionForOutcome(
    { runId: subagent.runId, sessionKey: subagent.childSessionKey, label: subagent.label },
    subagent.status,
  );
  return {
    owed,
    diagnosticTrace: getActiveDiagnosticTraceContext(),
    sessionId: parentSessionId,
    requester: JSON.stringify(owed.originFacts?.operatorSource) ?? "",
    options: {
      deliveryContext: subagent.deliveryContext,
      subagentCompletions: completion ? [completion] : [],
      media: subagent.media,
      turnTainted: subagent.turnTainted,
      get resumesRunId() {
        return resumedTurnRunId(owed, subagent.runId);
      },
      get timeoutOverrideSeconds() {
        const parent = parentRunOf(owed);
        return parent?.childSessionIdentity?.sessionId === parentSessionId
          ? (parent.runTimeoutSeconds ?? 0)
          : undefined;
      },
      get deliver() {
        return staysPrivate(subagent) || isCollected(subagent) ? false : undefined;
      },
      get privateCompletion() {
        return staysPrivate(subagent) || undefined;
      },
      get replyExpectation() {
        return staysPrivate(subagent)
          ? undefined
          : resumedTurnRunId(owed, subagent.runId)
            ? "required"
            : "optional";
      },
      get unansweredText() {
        return staysPrivate(subagent) || isCollected(subagent)
          ? undefined
          : `“${subagent.label}” has finished, but I couldn't write up the result. Ask me for it and I'll tell you what it found.`;
      },
      onAdopted: async (readByRunId) => {
        if (subagentRuns.has(subagent.runId)) {
          resultsBeingRead.add(subagent.runId);
          await mutateSubagentRuns([subagent.runId], (rows) => {
            const postimages = new Map(rows);
            for (const [id, run] of rows) {
              postimages.set(id, {
                ...run,
                delivery: { status: "pending", ...run.delivery, readByRunId },
              });
            }
            return { value: undefined, postimages };
          });
        }
      },
      onCompleted: (turn) => {
        if (staysPrivate(subagent) && resultsBeingRead.has(subagent.runId) && sentNothing(turn)) {
          resultTurnEnds.set(subagent.runId, "silent");
        }
      },
    },
    onUnread: (stopped) => {
      if (stopped) {
        resultTurnEnds.set(subagent.runId, "stopped");
      } else {
        resultsBeingRead.delete(subagent.runId);
      }
    },
    revise: (saved) =>
      subagent.private && !staysPrivate(subagent)
        ? {
            ...saved,
            text: saved.text.replace(
              buildSubagentPrivateCompletionInstruction(subagent.deliveryContext),
              () => replyInstruction(owed.to.sessionKey, subagent.status === "ok"),
            ),
          }
        : saved,
    admit: () => admitRequester(owed, resolveGateway),
  };
}

function owedResult(
  run: SubagentRunRecord,
  agentId: string,
  text: string,
  {
    destination = run.requesterOrigin,
    turnTainted,
    id = resultId(run),
  }: { destination?: DeliveryContext; turnTainted?: true; id?: string } = {},
): OwedResult {
  const cfg = getRuntimeConfig();
  const sessionKey = run.requesterSessionKey;
  const storePath = resolveSessionStorePathForScope({ agentId, sessionKey }, cfg);
  const subagent: SubagentOrigin = {
    runId: run.runId,
    childSessionKey: run.childSessionKey,
    label: helperName(run),
    status: subagentCompletionStatus(run.endedReason, run.execution.outcome),
    deliveryContext: destination,
    private: run.completionTarget === "parent" ? true : undefined,
    turnTainted,
  };
  return {
    id,
    to: chatRef({ agentId, storePath, sessionKey }),
    kind: "exec",
    text,
    originFacts: {
      operatorSource: run.requesterOperatorSource,
      sourcePolicy: run.requesterSourcePolicy,
      sourceRunId: run.requesterTurnRunId,
      subagent,
    },
  };
}

/**
 * The result whose turn a restart cut off: a turn took it, but the run isn't marked delivered yet.
 * The resumed turn is admitted and answered like the first one.
 */
export async function findInterruptedResult(
  chat: { agentId: string; sessionKey: string; storePath: string; sessionId: string },
  interruptedRunId: string | undefined,
  resolveGateway: GatewayResolver,
): Promise<OwedWake | undefined> {
  let latest: { run: SubagentRunRecord; paused: boolean; id: string; seq: number } | undefined;
  for (const run of getSubagentRunsForRequesterSession(chat.sessionKey)) {
    const status = run.delivery?.status;
    if (run.requesterAgentId !== chat.agentId) {
      continue;
    }
    const linked = interruptedRunId && run.delivery?.readByRunId === interruptedRunId;
    if (status === "delivered" || status === "not_required") {
      if (linked) {
        latest = { run, paused: false, id: resultId(run), seq: Infinity };
      }
      continue;
    }
    const paused = isYieldedSubagentRun(run);
    const id = paused ? pauseNoticeId(run) : resultId(run);
    if (paused && !linked && !hasRequesterTurnYielded(run)) {
      const last = await findTranscriptEvent(chat, { kind: "latest-user" });
      if (asOptionalRecord(asOptionalRecord(last?.event)?.message)?.idempotencyKey !== id) {
        continue;
      }
    }
    const input = await readSessionSubmittedInput(chat, id, { includeSource: true });
    if (input?.source === "transcript" && (input.messageSeq ?? 0) >= (latest?.seq ?? 0)) {
      latest = { run, paused, id, seq: input.messageSeq ?? 0 };
    }
  }
  if (!latest) {
    return undefined;
  }
  const { run, paused, id } = latest;
  const destination = paused ? run.requesterOrigin : await answerDestination(run);
  const owed = owedResult(run, chat.agentId, "", { id, destination });
  return wakeForSubagentResult(owed, owed.originFacts.subagent, chat.sessionId, resolveGateway);
}

/**
 * Resolves once a turn has read the result, or once it is withheld or left for a restart.
 * `replyAfterChildren` is the run's answer once its own children had finished.
 */
export async function deliverSubagentResult(
  run: SubagentRunRecord,
  replyAfterChildren?: string,
): Promise<void> {
  const silent = replyAfterChildren ? isSilentReplyText(replyAfterChildren) : isSilent(run);
  if (silent && !pausedTurnOf(run.runId)) {
    return;
  }
  const reply: { text?: string; turnTainted?: true } = replyAfterChildren
    ? { text: replyAfterChildren, turnTainted: true }
    : await readSubagentRunAnnounceResult(run);
  const destination = await answerDestination(run);
  await deliverToParent(run, await resultText(run, silent ? undefined : reply.text, destination), {
    destination,
    turnTainted: reply.turnTainted,
  });
}

export const deliverSubagentPauseNotice = (run: SubagentRunRecord) =>
  deliverToParent(
    run,
    [
      "[Subagent Context] A child is paused awaiting a continuation; this is not a completion.",
      JSON.stringify({
        state: "paused",
        childSessionKey: run.childSessionKey,
        runId: run.runId,
        label: helperName(run),
      }),
      run.waitForMessage
        ? `The child will resume only through sessions_send to ${run.childSessionKey} without mode, or with mode "resume"; mode "followup" starts a separate turn and ends this wait. Do not wait for its completion without sending the needed continuation.`
        : `The child asks the question below while its background commands keep running. Answer with sessions_send to ${run.childSessionKey} and mode "resume". A command exit can resume it first, and then that send is refused: send the answer with mode "steer" only if the child is still running. Its completion arrives on its own.`,
      wrapPromptDataBlock({ label: "Acknowledgment", text: readPauseMessage(run) }),
    ].join("\n"),
    { id: pauseNoticeId(run) },
  );

/** Tells the parent that helpers still wait to start. This is not a helper's result. */
export async function deliverSubagentStallNotice(
  run: SubagentRunRecord,
  text: string,
): Promise<void> {
  const saved = owedResult(run, parentAgentId(run), text, { id: `subagent-stall:${run.runId}` });
  const owed: Owed = { ...saved, originFacts: { ...saved.originFacts, subagent: undefined } };
  if (!(await owe(owed))) {
    return;
  }
  await wakeForOwed({
    owed,
    sessionId: run.completionRequesterSessionId ?? "",
    requester: JSON.stringify(run.requesterOperatorSource) ?? "",
    options: { deliveryContext: run.requesterOrigin },
    admit: () => admitRequester(owed, gatewayOf(run)),
  }).settled;
}

function parentAgentId(run: SubagentRunRecord): string {
  const agentId = resolveSubagentRequesterAgentId(getRuntimeConfig(), run);
  if (!agentId) {
    throw new Error("The subagent's parent chat has no agent");
  }
  return agentId;
}

async function deliverToParent(
  run: SubagentRunRecord,
  text: string,
  options: Parameters<typeof owedResult>[3],
): Promise<void> {
  const owed = owedResult(run, parentAgentId(run), text, options);
  const parentSessionId = run.completionRequesterSessionId ?? "";
  if (isCronRunSessionKey(run.requesterSessionKey)) {
    await tellRunningAutomation(owed, parentSessionId);
    return;
  }
  await deliverOwedResult(owed, parentSessionId, gatewayOf(run));
}

/**
 * Saves a helper's result with its parent and wakes it. A parent chat that is gone gets nothing,
 * and neither does one that has already dropped the helper.
 */
export async function saveResultAndWake(
  owed: OwedResult,
  parentSessionId: string,
  resolveGateway: GatewayResolver,
) {
  const { subagent } = owed.originFacts;
  if (isSubagentDeliveryClosed(subagentRuns.get(subagent.runId)) || !(await owe(owed))) {
    return undefined;
  }
  return wakeForResultOf(
    subagent.runId,
    wakeForSubagentResult(owed, subagent, parentSessionId, resolveGateway),
  );
}

/** Resolves once a turn has read the result, or never will. */
export async function deliverOwedResult(
  owed: OwedResult,
  parentSessionId: string,
  resolveGateway: GatewayResolver,
): Promise<void> {
  const wake = await saveResultAndWake(owed, parentSessionId, resolveGateway);
  await wake?.settled;
}
