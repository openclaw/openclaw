import {
  buildAgentRunTerminalOutcomeFromWaitResult,
  classifyAgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import { SessionFollowupCompletion } from "../../agents/subagents/completion/session-followup-completion.js";
import type { FollowupReply } from "../../agents/subagents/completion/session-followup-completion.types.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import type { AgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import type { ReplyPayload } from "../reply-payload.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { runOutsideAdmittedTurnScopes } from "./queue/drain-admission-scope.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";

export function reportSourceReplyTerminalOutcome(
  run: AgentTurnParams["followupRun"],
  outcome: AgentRunTerminalOutcome | undefined,
  report: GetReplyOptions["onAgentRunTerminalOutcome"],
) {
  const source = run.queuedFollowupReplyDisposition;
  if (source?.kind !== "drop" || source.reason !== "completion-retained") {
    if (outcome) {
      report?.(outcome);
    }
    return;
  }
  const handoff = source.handoff;
  if (handoff) {
    delete source.handoff;
    try {
      report?.(outcome ?? "failed", { runId: handoff.runId });
    } finally {
      handoff.publish();
    }
  }
}

export function prepareSourceReplyContinuation(
  params: Pick<
    AgentTurnParams,
    "followupRun" | "sessionKey" | "opts" | "storePath" | "getActiveSessionEntry"
  >,
  runId: string,
) {
  const { followupRun, getActiveSessionEntry, storePath } = params;
  const { queuedFollowupReplyDisposition: source, originatingChannel: channel, run } = followupRun;
  const sessionKey = params.sessionKey ?? run.sessionKey;
  if (
    source?.kind !== "deliver" ||
    !source.deliver.onYielded ||
    !source.deliver.ownsCompletion?.(channel) ||
    !sessionKey
  ) {
    return undefined;
  }
  let releaseCallbacks: (() => void) | undefined;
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
    sourceReply: true,
  });
  const publishYield = () => {
    if (!signal.aborted) {
      void (async () => source.deliver.onYielded?.(runId))().catch((error: unknown) =>
        defaultRuntime.error?.(`source yield notification: ${formatErrorMessage(error)}`),
      );
    }
    completion.finishExecution(runId);
    void runOutsideAdmittedTurnScopes(async () => {
      try {
        let reply: FollowupReply | undefined;
        let payloads: ReplyPayload[] = [];
        try {
          reply = await completion.take();
          if (
            !signal.aborted &&
            !suppressReply &&
            reply?.status === "ok" &&
            reply.payloads?.length
          ) {
            const entry = storePath
              ? await readSessionEntryReadOnlyInWorker({
                  storePath,
                  sessionKey,
                  agentId: run.agentId,
                  projection: "list",
                })
              : getActiveSessionEntry();
            const cfg = followupRun.readAdmissionConfig?.() ?? selectLiveRuntimeConfig(run.config);
            if (
              resolveSendPolicy({
                cfg,
                entry,
                sessionKey: run.runtimePolicySessionKey ?? sessionKey,
                channel: channel ?? run.messageProvider,
                chatType: normalizeChatType(
                  followupRun.originatingChatType ?? run.chatType ?? entry?.chatType,
                ),
              }) === "allow"
            ) {
              payloads = selectSourceDeliverablePayloads(reply.payloads, run);
            }
          }
        } catch (error) {
          reply = { status: "error", error: formatErrorMessage(error) };
        }
        if (signal.aborted) {
          return;
        }
        const terminal = reply && buildAgentRunTerminalOutcomeFromWaitResult(reply);
        const classification = terminal && classifyAgentRunTerminalOutcome(terminal);
        await source.deliver({
          kind: "queued-followup",
          runId: completion.runId,
          originatingChannel: channel,
          payloads: classification === "success" ? payloads : [],
          completion:
            classification === "success"
              ? { kind: "completed" }
              : classification === "cancellation"
                ? { kind: "aborted" }
                : { kind: "failed", error: reply?.error ?? "Agent run failed" },
        });
      } finally {
        try {
          completion.close();
        } finally {
          releaseCallbacks?.();
        }
      }
    }).catch((error: unknown) =>
      defaultRuntime.error?.(`source reply continuation: ${formatErrorMessage(error)}`),
    );
  };
  completion.markAccepted(runId);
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
      releaseCallbacks = followupRun[replyCallbackCustody]?.retain();
      transferred = true;
      followupRun.queuedFollowupReplyDisposition = {
        kind: "drop",
        reason: "completion-retained",
        handoff: { runId, publish: publishYield },
      };
    },
    close() {
      if (!transferred) {
        completion.close();
      }
    },
  };
}
