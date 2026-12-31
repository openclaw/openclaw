import {
  buildAgentRunTerminalOutcomeFromWaitResult,
  classifyAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import { waitForAgentRunReply } from "../../agents/run-wait.js";
import { helpersAwaitedByTurn } from "../../agents/subagents/registry/subagent-registry-read.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { collectRunAnswer } from "../../infra/resumed-agent-run-replies.js";
import { defaultRuntime } from "../../runtime.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import type { ReplyPayload } from "../reply-payload.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { runOutsideAdmittedTurnScopes } from "./queue/drain-admission-scope.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";

const WAIT_INTERVAL_MS = 60_000;

/** A source that waits for one final answer gets it from the turn that continues a paused run. */
export function prepareSourceReplyContinuation(
  params: Pick<AgentTurnParams, "followupRun" | "opts">,
  runId: string,
) {
  const { followupRun } = params;
  const { queuedFollowupReplyDisposition: source, originatingChannel: channel } = followupRun;
  if (
    source?.kind !== "deliver" ||
    !source.deliver.onYielded ||
    !source.deliver.ownsCompletion?.(channel)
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
  const readAnswer = async (): Promise<
    Pick<QueuedFollowupReplyBatch, "runId" | "payloads" | "completion">
  > => {
    const reply = await waitForAgentRunReply({
      runId,
      timeoutMs: WAIT_INTERVAL_MS,
      resumed: true,
      untilTerminal: true,
      signal,
    });
    const terminal = buildAgentRunTerminalOutcomeFromWaitResult(reply);
    const classification = terminal && classifyAgentRunTerminalOutcome(terminal);
    const answeredBy = reply.runId ?? runId;
    if (classification === "cancellation") {
      return { runId: answeredBy, payloads: [], completion: { kind: "aborted" } };
    }
    if (classification !== "success" || reply.yielded || !reply.payloads) {
      throw new Error(reply.error ?? "The paused run ended without an answer.");
    }
    return {
      runId: answeredBy,
      payloads: suppressReply
        ? []
        : selectSourceDeliverablePayloads(reply.payloads as ReplyPayload[], followupRun.run),
      completion: { kind: "completed" },
    };
  };
  return {
    settle(result: AgentTurnExecutionResult) {
      if (
        result.outcome.kind !== "settled" ||
        result.outcome.status !== "ok" ||
        !result.outcome.result.meta.yielded ||
        helpersAwaitedByTurn(runId).length === 0
      ) {
        return;
      }
      const stopCollecting = collectRunAnswer(runId);
      const releaseCallbacks = followupRun[replyCallbackCustody]?.retain();
      followupRun.queuedFollowupReplyDisposition = { kind: "drop", reason: "completion-retained" };
      if (!signal.aborted) {
        void (async () => source.deliver.onYielded?.(runId))().catch((error: unknown) =>
          defaultRuntime.error?.(`source yield notification: ${formatErrorMessage(error)}`),
        );
      }
      void runOutsideAdmittedTurnScopes(async () => {
        try {
          const answer = await readAnswer().catch((error: unknown) => ({
            runId,
            payloads: [],
            completion: { kind: "failed" as const, error: formatErrorMessage(error) },
          }));
          if (!signal.aborted) {
            await source.deliver({
              kind: "queued-followup",
              originatingChannel: channel,
              ...answer,
            });
          }
        } finally {
          stopCollecting();
          releaseCallbacks?.();
        }
      }).catch((error: unknown) =>
        defaultRuntime.error?.(`source reply continuation: ${formatErrorMessage(error)}`),
      );
    },
  };
}
