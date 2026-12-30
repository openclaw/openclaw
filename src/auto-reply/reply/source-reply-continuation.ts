import {
  buildAgentRunTerminalOutcomeFromWaitResult,
  classifyAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { listYieldAwaitedCommands } from "../../agents/bash-process-registry.js";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import { SessionFollowupCompletion } from "../../agents/subagents/completion/session-followup-completion.js";
import { acquireTranscriptLease } from "../../config/sessions/transcript-lease.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import type { ReplyPayload } from "../reply-payload.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { runOutsideAdmittedTurnScopes } from "./queue/drain-admission-scope.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import { holdSourceReplyForCommands } from "./yielded-source-replies.js";

export function prepareSourceReplyContinuation(
  params: Pick<AgentTurnParams, "followupRun" | "sessionKey" | "opts">,
  runId: string,
) {
  const { followupRun } = params;
  const { queuedFollowupReplyDisposition: source, originatingChannel: channel } = followupRun;
  const sessionKey = params.sessionKey ?? followupRun.run.sessionKey;
  if (
    source?.kind !== "deliver" ||
    !source.deliver.onYielded ||
    !source.deliver.ownsCompletion?.(channel) ||
    !sessionKey
  ) {
    return undefined;
  }
  const { deliverAfterCommands } = source.deliver;
  const suppressReply =
    source.sendPolicy !== "allow" ||
    (followupRun.currentInboundEventKind === "room_event" && !isInternalMessageChannel(channel));
  const signal =
    followupRun.turnAdoptionLifecycle?.abortSignal ??
    followupRun.abortSignal ??
    params.opts?.abortSignal ??
    new AbortController().signal;
  const completion = SessionFollowupCompletion.bind({
    runId,
    targetSessionKey: sessionKey,
    custody: {
      signal,
      assertCurrent: () => signal.throwIfAborted(),
      release: () => undefined,
    },
    getSourceReplyDeliveryMode: () => followupRun.run.sourceReplyDeliveryMode ?? "automatic",
  });
  const selectPayloads = (payloads: ReplyPayload[]) =>
    suppressReply ? [] : selectSourceDeliverablePayloads(payloads, followupRun.run);
  const deliverRetainedReply = async (releaseCallbacks?: () => void) => {
    using resources = new DisposableStack();
    if (releaseCallbacks) {
      resources.defer(releaseCallbacks);
    }
    resources.defer(() => completion.close());
    let outcome: QueuedFollowupReplyBatch["completion"];
    let payloads: ReplyPayload[] = [];
    try {
      const reply = await completion.take();
      const terminal = buildAgentRunTerminalOutcomeFromWaitResult(reply);
      const classification = terminal && classifyAgentRunTerminalOutcome(terminal);
      if (classification === "success") {
        const prepared = reply?.preparedReply;
        if (!prepared) {
          throw new Error("The resumed answer has no current session.");
        }
        const transcript = await acquireTranscriptLease(prepared.chat, prepared);
        resources.defer(transcript.release);
        completion.assertCurrent();
        transcript.assertCurrent();
        payloads = selectPayloads(prepared.payloads);
        outcome = { kind: "completed" };
      } else {
        outcome =
          classification === "cancellation"
            ? { kind: "aborted" }
            : { kind: "failed", error: reply?.error ?? "Agent run failed" };
      }
    } catch (error) {
      outcome = { kind: "failed", error: formatErrorMessage(error) };
    }
    if (!signal.aborted) {
      await source.deliver({
        kind: "queued-followup",
        runId: completion.runId,
        originatingChannel: channel,
        payloads,
        completion: outcome,
      });
    }
  };
  completion.markAccepted(runId);
  return {
    async settle(result: AgentTurnExecutionResult) {
      if (
        result.outcome.kind !== "settled" ||
        result.outcome.status !== "ok" ||
        !result.outcome.result.meta.yielded
      ) {
        return;
      }
      const settlement = await completion.settle(runId, { status: "ok", yielded: true });
      const commands =
        settlement.kind !== "yielded" && deliverAfterCommands
          ? listYieldAwaitedCommands(runId, sessionKey)
          : [];
      if (settlement.kind !== "yielded" && commands.length === 0) {
        return;
      }
      const releaseCallbacks = followupRun[replyCallbackCustody]?.retain();
      followupRun.queuedFollowupReplyDisposition = { kind: "drop", reason: "completion-retained" };
      if (!signal.aborted) {
        void (async () => source.deliver.onYielded?.(runId))().catch((error: unknown) =>
          defaultRuntime.error?.(`source yield notification: ${formatErrorMessage(error)}`),
        );
      }
      if (deliverAfterCommands && commands.length > 0) {
        completion.close();
        holdSourceReplyForCommands({
          runId,
          commands,
          signal,
          deliver: async (reply, outcome) => {
            try {
              if (signal.aborted) {
                return false;
              }
              const payloads = selectPayloads(reply);
              const stored = await deliverAfterCommands({
                kind: "queued-followup",
                runId,
                originatingChannel: channel,
                payloads,
                completion: outcome,
              });
              if (payloads.length > 0 && !stored) {
                throw new Error("The request did not store the answer.");
              }
              return stored;
            } finally {
              releaseCallbacks?.();
            }
          },
        });
        return;
      }
      completion.finishExecution(runId);
      void runOutsideAdmittedTurnScopes(() => deliverRetainedReply(releaseCallbacks)).catch(
        (error: unknown) =>
          defaultRuntime.error?.(`source reply continuation: ${formatErrorMessage(error)}`),
      );
    },
    close() {
      if (followupRun.queuedFollowupReplyDisposition === source) {
        completion.close();
      }
    },
  };
}
