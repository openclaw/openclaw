import {
  buildAgentRunTerminalOutcomeFromWaitResult,
  classifyAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { SessionFollowupCompletion } from "../../agents/subagents/completion/session-followup-completion.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { notifyPreparedAgentRunStart } from "../agent-run-start.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { runOutsideAdmittedTurnScopes } from "./queue/drain-admission-scope.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";

export function prepareSourceReplyContinuation(params: AgentTurnParams, runId: string) {
  const source = params.followupRun.queuedFollowupReplyDisposition;
  const channel = params.followupRun.originatingChannel;
  const sessionKey = params.sessionKey ?? params.followupRun.run.sessionKey;
  if (
    source?.kind !== "deliver" ||
    !source.deliver.onYielded ||
    !source.deliver.ownsCompletion?.(channel) ||
    !sessionKey
  ) {
    return undefined;
  }
  const holds = new DisposableStack();
  const callbackCustody = params.followupRun[replyCallbackCustody];
  if (callbackCustody) {
    holds.defer(callbackCustody.retain());
  }
  const signal =
    params.followupRun.abortSignal ?? params.opts?.abortSignal ?? new AbortController().signal;
  const deliver = (
    id: string,
    payloads: QueuedFollowupReplyBatch["payloads"],
    completion: QueuedFollowupReplyBatch["completion"],
  ) =>
    source.deliver({
      kind: "queued-followup",
      runId: id,
      originatingChannel: channel,
      payloads,
      completion,
    });
  let completion: SessionFollowupCompletion;
  try {
    completion = SessionFollowupCompletion.bind({
      runId,
      targetAgentId: params.followupRun.run.agentId,
      targetSessionKey: sessionKey,
      custody: {
        signal,
        assertCurrent: () => signal.throwIfAborted(),
        release: () => holds.dispose(),
      },
      sourceReply: {
        onStarted: (id) =>
          notifyPreparedAgentRunStart(params.followupRun.runObservers, {
            runId: id,
            transcriptStart: null,
          }),
        onYielded: async (id) => {
          await source.deliver.onYielded?.(id);
        },
      },
    });
    completion.markAccepted(runId);
  } catch (error) {
    holds.dispose();
    throw error;
  }
  let transferred = false;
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
        return;
      }
      transferred = true;
      void runOutsideAdmittedTurnScopes(async () => {
        let batch: Pick<QueuedFollowupReplyBatch, "payloads" | "completion">;
        try {
          const reply = await completion.take();
          const text = reply?.replyText;
          const terminal = reply && buildAgentRunTerminalOutcomeFromWaitResult(reply);
          const classification = terminal && classifyAgentRunTerminalOutcome(terminal);
          batch =
            classification === "success"
              ? { payloads: text ? [{ text }] : [], completion: { kind: "completed" } }
              : classification === "cancellation"
                ? { payloads: [], completion: { kind: "aborted" } }
                : {
                    payloads: [],
                    completion: { kind: "failed", error: reply?.error ?? "Agent run failed" },
                  };
        } catch (error) {
          batch = {
            payloads: [],
            completion: { kind: "failed", error: formatErrorMessage(error) },
          };
        }
        try {
          await deliver(completion.runId, batch.payloads, batch.completion);
        } finally {
          completion.close();
        }
      }).catch((error: unknown) =>
        defaultRuntime.error?.(`source reply continuation: ${formatErrorMessage(error)}`),
      );
    },
    close() {
      completion.finishExecution(runId);
      if (!transferred) {
        completion.close();
      }
    },
  };
}
