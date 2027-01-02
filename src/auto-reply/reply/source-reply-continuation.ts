import {
  buildAgentRunTerminalOutcomeFromWaitResult,
  classifyAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import { SessionFollowupCompletion } from "../../agents/subagents/completion/session-followup-completion.js";
import type { FollowupCompletionRequest } from "../../agents/subagents/completion/session-followup-completion.types.js";
import { acquireTranscriptLease } from "../../config/sessions/transcript-lease.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import type { ReplyPayload } from "../reply-payload.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { runOutsideAdmittedTurnScopes } from "./queue/drain-admission-scope.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import {
  bindSteeredReplyCompletion,
  captureSteeredReplyPayloads,
  finishSteeredReplyCompletion,
  retainSteeredReplyCompletion,
} from "./steered-reply-completion.js";

export function prepareSourceReplyContinuation(
  params: Pick<AgentTurnParams, "followupRun" | "sessionKey" | "opts" | "replyOperation">,
  runId: string,
) {
  const { followupRun } = params;
  const { queuedFollowupReplyDisposition: source, originatingChannel: channel } = followupRun;
  const sessionKey = params.sessionKey ?? followupRun.run.sessionKey;
  if (!sessionKey) {
    return undefined;
  }
  const ownedSource =
    source?.kind === "deliver" &&
    source.deliver.onYielded &&
    source.deliver.ownsCompletion?.(channel)
      ? source
      : undefined;
  if (!ownedSource && !followupRun.run.internalEventExecution) {
    return undefined;
  }
  const suppressReply =
    (ownedSource !== undefined && ownedSource.sendPolicy !== "allow") ||
    (followupRun.currentInboundEventKind === "room_event" && !isInternalMessageChannel(channel));
  const signal =
    followupRun.turnAdoptionLifecycle?.abortSignal ??
    followupRun.abortSignal ??
    params.opts?.abortSignal ??
    new AbortController().signal;
  let completion: SessionFollowupCompletion<FollowupCompletionRequest> | undefined;
  let reply: ReturnType<SessionFollowupCompletion<FollowupCompletionRequest>["take"]> | undefined;
  let retained = false;
  const retainContinuation = () => {
    if (reply) {
      return;
    }
    reply = followupRun.run.internalEventExecution
      ? SessionFollowupCompletion.observeSourceReply(runId, sessionKey)
      : undefined;
    if (!reply) {
      completion = SessionFollowupCompletion.bind({
        runId,
        targetSessionKey: sessionKey,
        custody: {
          signal,
          assertCurrent: () => signal.throwIfAborted(),
          release: () => undefined,
        },
        getSourceReplyDeliveryMode: () => followupRun.run.sourceReplyDeliveryMode ?? "automatic",
      });
      completion.markAccepted(runId);
      reply = completion.take();
    }
    void reply?.catch(() => {});
  };
  bindSteeredReplyCompletion(params.replyOperation, runId, followupRun, retainContinuation);
  if (ownedSource) {
    retainContinuation();
  }
  const deliverRetainedReply = async (releaseCallbacks?: () => void) => {
    using resources = new DisposableStack();
    if (releaseCallbacks) {
      resources.defer(releaseCallbacks);
    }
    resources.defer(() => completion?.close());
    let outcome: QueuedFollowupReplyBatch["completion"];
    let payloads: ReplyPayload[] = [];
    try {
      const resumed = await reply;
      const terminal = buildAgentRunTerminalOutcomeFromWaitResult(resumed);
      const classification = terminal && classifyAgentRunTerminalOutcome(terminal);
      if (classification === "success") {
        const prepared = resumed?.preparedReply;
        if (!prepared) {
          throw new Error("The resumed answer has no current session.");
        }
        const transcript = await acquireTranscriptLease(prepared.chat, prepared);
        resources.defer(transcript.release);
        completion?.assertCurrent();
        transcript.assertCurrent();
        if (!suppressReply) {
          payloads = selectSourceDeliverablePayloads(prepared.payloads, followupRun.run);
        }
        outcome = { kind: "completed" };
      } else {
        outcome =
          classification === "cancellation"
            ? { kind: "aborted" }
            : { kind: "failed", error: resumed?.error ?? "Agent run failed" };
      }
    } catch (error) {
      outcome = { kind: "failed", error: formatErrorMessage(error) };
    }
    try {
      if (!signal.aborted) {
        await captureSteeredReplyPayloads(params.replyOperation)(payloads, "raw");
        await ownedSource?.deliver({
          kind: "queued-followup",
          runId: completion?.runId ?? runId,
          originatingChannel: channel,
          payloads,
          completion: outcome,
        });
      }
    } catch (error) {
      outcome = { kind: "failed", error: formatErrorMessage(error) };
    } finally {
      await finishSteeredReplyCompletion(
        params.replyOperation,
        signal.aborted ? { kind: "aborted" } : outcome,
      );
    }
  };
  return {
    async settle(result: AgentTurnExecutionResult) {
      if (
        !reply ||
        result.outcome.kind !== "settled" ||
        result.outcome.status !== "ok" ||
        !result.outcome.result.meta.yielded
      ) {
        return;
      }
      const settlement = await completion?.settle(runId, { status: "ok", yielded: true });
      if (settlement && settlement.kind !== "yielded") {
        await finishSteeredReplyCompletion(params.replyOperation, {
          kind: "failed",
          error: settlement.reply.error ?? "Agent run failed",
        });
        return;
      }
      retained = true;
      const releaseCallbacks = ownedSource
        ? followupRun[replyCallbackCustody]?.retain()
        : undefined;
      if (ownedSource) {
        followupRun.queuedFollowupReplyDisposition = {
          kind: "drop",
          reason: "completion-retained",
        };
      }
      retainSteeredReplyCompletion(params.replyOperation);
      if (!signal.aborted) {
        void (async () => ownedSource?.deliver.onYielded?.(runId))().catch((error: unknown) =>
          defaultRuntime.error?.(`source yield notification: ${formatErrorMessage(error)}`),
        );
      }
      completion?.finishExecution(runId);
      void runOutsideAdmittedTurnScopes(() => deliverRetainedReply(releaseCallbacks)).catch(
        (error: unknown) =>
          defaultRuntime.error?.(`source reply continuation: ${formatErrorMessage(error)}`),
      );
    },
    close() {
      if (!retained) {
        completion?.close();
      }
    },
  };
}
