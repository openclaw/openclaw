import {
  buildAgentRunTerminalOutcomeFromWaitResult,
  classifyAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { waitForExecYieldWake } from "../../agents/bash-process-registry.js";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import { SessionFollowupCompletion } from "../../agents/subagents/completion/session-followup-completion.js";
import { acquireTranscriptLease } from "../../config/sessions/transcript-lease.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type {
  QueuedFollowupReplyBatch,
  QueuedFollowupReplyReceipt,
} from "../get-reply-options.types.js";
import {
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  type ReplyPayload,
} from "../reply-payload.js";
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
  const replyMode = () => followupRun.run.sourceReplyDeliveryMode ?? "automatic";
  const completion = SessionFollowupCompletion.bind({
    runId,
    targetSessionKey: sessionKey,
    custody: {
      signal,
      assertCurrent: () => signal.throwIfAborted(),
      release: () => undefined,
    },
    getSourceReplyDeliveryMode: replyMode,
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
  const waitForCommand = () => {
    let releaseCallbacks: (() => void) | undefined;
    const handover = new AbortController();
    let answered = false;
    const deliver = async (
      batch: QueuedFollowupReplyBatch,
    ): Promise<QueuedFollowupReplyReceipt> => {
      if (batch.completion.kind === "progress" || answered) {
        return { visibleReplySent: false };
      }
      answered = true;
      using resources = new DisposableStack();
      resources.defer(() => releaseCallbacks?.());
      if (signal.aborted) {
        return { visibleReplySent: false };
      }
      const payloads = suppressReply
        ? []
        : selectSourceDeliverablePayloads(batch.payloads, followupRun.run);
      const owned = { ...batch, payloads };
      if (source.deliver.deliverWithReceipt) {
        return await source.deliver.deliverWithReceipt(owned);
      }
      // A callback without a receipt has delivered the reply.
      await source.deliver(owned);
      return { visibleReplySent: true };
    };
    const deliverAnswer = (answer: QueuedFollowupReplyBatch["completion"]) =>
      deliver({
        kind: "queued-followup",
        runId,
        originatingChannel: channel,
        payloads: reply.finals,
        completion: answer,
      });
    const reply: YieldedSourceReply = {
      finals: [],
      replyMode: replyMode(),
      // Media and host notices give a waiting request nothing to show.
      hasAnswer: () =>
        reply.finals.some(
          (payload) =>
            Boolean(payload.text?.trim()) &&
            !isHostNoticePayload(payload) &&
            isReplyPayloadTerminalContent(payload),
        ),
      send: async () => {
        // Another command can still bring the text, so this wake does not close the request.
        if (handover.signal.aborted || (!reply.hasAnswer() && reply.awaitsOtherCommands?.())) {
          return false;
        }
        return (await deliverAnswer({ kind: "completed" })).visibleReplySent;
      },
      deliver: Object.assign(deliver, {
        ownsCompletion: source.deliver.ownsCompletion,
        // The next wait owns the task now, so a command left from this one must not take its reply.
        onYielded: () => handover.abort(),
      }),
    };
    const wake = waitForExecYieldWake(
      runId,
      sessionKey,
      AbortSignal.any([signal, handover.signal]),
      reply,
    );
    if (!wake) {
      return undefined;
    }
    completion.close();
    return async (release?: () => void) => {
      releaseCallbacks = release;
      const resumed = await wake;
      if (handover.signal.aborted) {
        return;
      }
      await deliverAnswer(
        resumed
          ? { kind: "completed" }
          : {
              kind: "failed",
              error: "The command did not resume the chat.",
              notice:
                "The awaited command ended without an answer. Check its result before retrying.",
              noticeIsPeerSafe: true,
            },
      );
    };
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
      const command = settlement.kind === "yielded" ? undefined : waitForCommand();
      if (settlement.kind !== "yielded" && !command) {
        return;
      }
      const releaseCallbacks = followupRun[replyCallbackCustody]?.retain();
      followupRun.queuedFollowupReplyDisposition = { kind: "drop", reason: "completion-retained" };
      if (!signal.aborted) {
        void (async () => source.deliver.onYielded?.(runId))().catch((error: unknown) =>
          defaultRuntime.error?.(`source yield notification: ${formatErrorMessage(error)}`),
        );
      }
      completion.finishExecution(runId);
      const deliverOwed = command ?? deliverRetainedReply;
      void runOutsideAdmittedTurnScopes(() => deliverOwed(releaseCallbacks)).catch(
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
