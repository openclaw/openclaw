import {
  buildAgentRunTerminalOutcomeFromWaitResult,
  classifyAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { waitForExecYieldWake } from "../../agents/bash-process-registry.js";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import {
  COMMAND_DID_NOT_RESUME,
  SessionFollowupCompletion,
} from "../../agents/subagents/completion/session-followup-completion.js";
import { acquireTranscriptLease } from "../../config/sessions/transcript-lease.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import type { ReplyPayload } from "../reply-payload.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { runOutsideAdmittedTurnScopes } from "./queue/drain-admission-scope.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import type { YieldedSourceReply } from "./session-event-contract.js";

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
        if (!suppressReply) {
          payloads = selectSourceDeliverablePayloads(prepared.payloads, followupRun.run);
        }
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
  const retain = () => {
    const releaseCallbacks = followupRun[replyCallbackCustody]?.retain();
    followupRun.queuedFollowupReplyDisposition = { kind: "drop", reason: "completion-retained" };
    if (!signal.aborted) {
      void (async () => source.deliver.onYielded?.(runId))().catch((error: unknown) =>
        defaultRuntime.error?.(`source yield notification: ${formatErrorMessage(error)}`),
      );
    }
    return releaseCallbacks;
  };
  /** The command's wake turn owes the answer; a wake that yields again passes the debt on. */
  const waitForCommand = () => {
    let releaseCallbacks: (() => void) | undefined;
    let passedOn = false;
    let answered = false;
    const deliver = async ({ payloads, completion: outcome }: QueuedFollowupReplyBatch) => {
      if (outcome.kind === "progress" || answered) {
        return;
      }
      answered = true;
      using resources = new DisposableStack();
      resources.defer(() => releaseCallbacks?.());
      if (!signal.aborted) {
        await source.deliver({
          kind: "queued-followup",
          runId,
          originatingChannel: channel,
          payloads: suppressReply ? [] : selectSourceDeliverablePayloads(payloads, followupRun.run),
          completion: outcome,
        });
      }
    };
    const reply: YieldedSourceReply = {
      finals: [],
      deliver: Object.assign(deliver, {
        ownsCompletion: source.deliver.ownsCompletion,
        onYielded: () => {
          passedOn = true;
        },
      }),
    };
    const wake = waitForExecYieldWake(runId, sessionKey, signal, reply);
    if (!wake) {
      return false;
    }
    releaseCallbacks = retain();
    void runOutsideAdmittedTurnScopes(async () => {
      const resumed = await wake;
      if (!passedOn) {
        const outcome = resumed
          ? ({ kind: "completed" } as const)
          : ({ kind: "failed", error: COMMAND_DID_NOT_RESUME } as const);
        await deliver({
          kind: "queued-followup",
          runId,
          originatingChannel: channel,
          payloads: reply.finals,
          completion: outcome,
        });
      }
    }).catch((error: unknown) =>
      defaultRuntime.error?.(`source reply command wake: ${formatErrorMessage(error)}`),
    );
    return true;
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
      if (settlement.kind !== "yielded") {
        if (waitForCommand()) {
          completion.close();
        }
        return;
      }
      const releaseCallbacks = retain();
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
