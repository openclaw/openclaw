import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../gateway/session-utils-store-worker.js";
import type { GatewaySessionStoreTargetWithStore } from "../../gateway/session-utils-store.types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { recordSessionParticipantBestEffort } from "../../sessions/session-participant-recording.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import { isTerminalAgentWaitTimeout, waitForAgentRunReply } from "../run-wait.js";
import { wrapPromptDataBlock } from "../sanitize-for-prompt.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "./gateway-caller-context.js";
import { runWithGatewayToolContinuationContext } from "./in-process-gateway.js";
import { recordSessionToolActionFact } from "./sessions-access.js";
import { resolveSessionsSendReply, sendReplyResult } from "./sessions-send-helpers.js";
import { runSessionsSendA2AFlow } from "./sessions-send-tool.a2a.js";
import type { SessionsSendStart } from "./sessions-send-tool.delivery.js";
import type { AgentStepSession } from "./sessions-send-tool.types.js";
import { jsonResult } from "./tool-results.js";
const log = createSubsystemLogger("agents/sessions-send");

type SelfReplyCustody = { assertCurrent: () => void; release: () => void };

/** Reports the answer to a message that a chat sent to itself, once its turn has finished. */
function startSessionsSendReplyFlow(
  params: Parameters<typeof runSessionsSendA2AFlow>[0],
  custody?: SelfReplyCustody,
  observeRun?: Parameters<typeof waitForAgentRunReply>[0]["callGateway"],
) {
  const run = async () => {
    const reply =
      params.reply ??
      (custody &&
        (await waitForAgentRunReply({
          runId: params.runId,
          timeoutMs: Math.min(params.replyTimeoutMs, 60_000),
          callGateway: observeRun ?? params.callGateway,
          untilTerminal: true,
        })));
    custody?.assertCurrent();
    await runSessionsSendA2AFlow({ ...params, reply });
  };
  const admitted = createDeferredCore();
  void runWithGatewayToolContinuationContext(
    () => {
      admitted.resolve();
      return runWithGatewayDetachedWorkContinuation(
        () =>
          runOutsidePreparedModelRuntimePluginGenerationScope(() =>
            runWithoutOwnedSessionTranscriptWrites(run),
          ),
        "session:a2a-send",
      );
    },
    { retainRequester: true, agentId: params.requesterAgentId },
  )
    .catch((error: unknown) => {
      admitted.resolve();
      log.warn("sessions_send reply flow admission failed", {
        runId: params.runId,
        error: formatErrorMessage(error),
      });
    })
    .finally(() => custody?.release());
  return admitted.promise;
}

export type SessionsSendReplyContext = Omit<
  Parameters<typeof startSessionsSendReplyFlow>[0],
  "runId" | "reply"
> & {
  replyMode?: "self" | "one-way";
  requesterSession?: AgentStepSession;
};

export function prepareSessionsSendReplyContext(params: {
  callerOwnsCompletion: boolean;
  requesterIsSubagent: boolean;
  ownedTask: boolean;
  isIsolatedCronRequester: boolean;
  targetIsSubagent: boolean;
  sameSession: boolean;
  requesterTarget: GatewaySessionStoreTargetWithStore;
  requesterSessionId?: string;
  context: Omit<
    SessionsSendReplyContext,
    "replyMode" | "requesterSession" | "requesterDeliveryGeneration"
  >;
}): SessionsSendReplyContext {
  const caller = getGatewayToolCallerIdentity();
  const { requesterOrigin } = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
  const requester =
    caller && requesterOrigin
      ? {
          agentId: caller.agentId,
          sessionKey: caller.sessionKey,
          runtimePolicySessionKey: caller.runtimePolicySessionKey,
          requesterOrigin,
        }
      : undefined;
  const requesterSessionEntry = params.requesterTarget.store[params.requesterTarget.canonicalKey];
  const requesterSessionId = params.requesterSessionId ?? requesterSessionEntry?.sessionId;
  const requesterSession = requesterSessionId
    ? {
        sessionId: requesterSessionId,
        lifecycleRevision: requesterSessionEntry?.lifecycleRevision,
      }
    : undefined;
  const requesterDeliveryGeneration =
    requesterSessionEntry && requesterSession
      ? chatRef({
          agentId: params.requesterTarget.agentId,
          storePath: params.requesterTarget.storePath,
          sessionKey: params.requesterTarget.canonicalKey,
        })
      : undefined;
  const taskOwned =
    params.callerOwnsCompletion ||
    params.requesterIsSubagent ||
    params.ownedTask ||
    params.isIsolatedCronRequester;
  return {
    ...params.context,
    requester,
    requesterSession,
    requesterDeliveryGeneration,
    replyMode: taskOwned
      ? undefined
      : params.targetIsSubagent
        ? "one-way"
        : params.sameSession
          ? "self"
          : undefined,
  };
}

async function readSessionsSendReply(params: {
  start: SessionsSendStart;
  registryCompletion: boolean;
  /** Registers an own helper's run whose reply the caller did not wait for. */
  owedReply?: { register: () => Promise<void>; release: () => void };
  takeSelfCustody?: () => SelfReplyCustody | undefined;
  observeRun?: Parameters<typeof waitForAgentRunReply>[0]["callGateway"];
  requesterTurnRunId?: string;
  replyContext: SessionsSendReplyContext;
  targetSession: GatewaySessionStoreTargetWithStore;
  cfg: OpenClawConfig;
  requesterAgentId: string;
  workerMessageOwner?: string;
  promptedAt: number;
  timeoutSeconds: number;
  deadlineAtMs: number;
  signal?: AbortSignal;
  targetIsSubagent: boolean;
  isIsolatedCronRequester: boolean;
}) {
  const {
    start,
    registryCompletion,
    owedReply,
    replyContext,
    targetSession,
    cfg,
    requesterAgentId,
    promptedAt,
    timeoutSeconds,
    targetIsSubagent,
    isIsolatedCronRequester,
  } = params;
  if (!start.ok) {
    return start.result;
  }
  const acceptedTargetSessionKey = start.a2aSessionKey ?? replyContext.targetSessionKey;
  const delayedDelivery = {
    status:
      registryCompletion ||
      (start.targetDisposition === "queued" && (replyContext.replyMode === "self" || owedReply))
        ? "pending"
        : "skipped",
  } as const;
  recordSessionToolActionFact({
    operation: "send",
    fact: "committed",
    targetAgentId: replyContext.targetAgentId,
    targetSessionKey: acceptedTargetSessionKey,
  });
  try {
    const acceptedTarget = start.a2aSessionKey
      ? await resolveGatewaySessionStoreTargetInWorker({
          cfg,
          key: acceptedTargetSessionKey,
          agentId: replyContext.targetAgentId,
          projection: "full",
        })
      : targetSession;
    if (start.a2aSessionKey && !acceptedTarget.store[acceptedTarget.canonicalKey]) {
      throw new Error("Accepted Cron parent has no stored session entry.");
    }
    recordSessionParticipantBestEffort({
      identity: params.workerMessageOwner
        ? { type: "profile", id: params.workerMessageOwner }
        : { type: "agent", id: requesterAgentId },
      promptedAt,
      agentId: acceptedTarget.agentId,
      sessionKey: acceptedTarget.canonicalKey,
      storePath: acceptedTarget.storePath,
      onError: (error) => log.warn("failed to record session participant", { error }),
    });
  } catch (error) {
    log.warn("failed to record session participant", { error });
  }
  const runId = start.runId;
  const accepted = () =>
    jsonResult({
      runId,
      status: "accepted",
      sessionKey: replyContext.displayKey,
      targetDisposition: start.targetDisposition,
      delivery: delayedDelivery,
    });
  const reportLater = async (
    notifyRequesterOnWaitFailure: boolean,
    reply?: Parameters<typeof startSessionsSendReplyFlow>[0]["reply"],
  ) => {
    if (registryCompletion || delayedDelivery.status === "skipped") {
      return;
    }
    if (owedReply) {
      await owedReply.register();
      return;
    }
    await startSessionsSendReplyFlow(
      {
        ...replyContext,
        runId,
        reply,
        targetSessionKey: acceptedTargetSessionKey,
        displayKey: start.a2aSessionKey ?? replyContext.displayKey,
        notifyRequesterOnWaitFailure: notifyRequesterOnWaitFailure && !isIsolatedCronRequester,
      },
      params.takeSelfCustody?.(),
      params.observeRun,
    );
  };
  const remainingMs = Math.max(0, params.deadlineAtMs - Date.now());
  const result =
    timeoutSeconds === 0 || start.targetDisposition === "steered" || remainingMs === 0
      ? undefined
      : await waitForAgentRunReply({
          runId,
          timeoutMs: remainingMs,
          callGateway: params.observeRun ?? replyContext.callGateway,
        });
  if (!result || result.yielded === true || result.status === "pending") {
    await reportLater(true);
    return accepted();
  }
  let acknowledgeInline: (() => Promise<void>) | undefined;
  const finishInline = async (
    response: ReturnType<typeof jsonResult>,
    reply: NonNullable<typeof result> = result,
  ) => {
    if (acknowledgeInline) {
      if (params.signal?.aborted) {
        return accepted();
      }
      await acknowledgeInline();
    }
    if (params.signal?.aborted && delayedDelivery.status === "pending" && !registryCompletion) {
      await reportLater(true, reply);
    }
    return response;
  };

  if (result.status === "timeout") {
    if (result.pendingError === true && result.error?.trim()) {
      await reportLater(targetIsSubagent);
      return jsonResult({
        runId,
        status: "timeout",
        error: result.error,
        sentBeforeError: true,
        sessionKey: replyContext.displayKey,
        delivery: delayedDelivery,
      });
    }
    if (!isTerminalAgentWaitTimeout(result)) {
      await reportLater(true);
      return accepted();
    }
  }
  let readCommandNotice: (() => string | undefined) | undefined;
  if (
    registryCompletion &&
    params.requesterTurnRunId &&
    (result.status === "ok" ||
      isTerminalAgentWaitTimeout(result) ||
      (result.status === "error" && result.endedAt !== undefined))
  ) {
    const requesterSessionKey = replyContext.requesterSessionKey;
    const requesterTurnRunId = params.requesterTurnRunId;
    if (!requesterSessionKey) {
      throw new Error("Inline child result is missing its requester session.");
    }
    const { acknowledgeSubagentResultForRequesterTurn } =
      await import("../subagents/registry/subagent-registry-requester-claim.js");
    const { describeReadyEndedSubagentCommands, pendingDescendantReview } =
      await import("../subagents/registry/subagent-registry-execution-cleanup.js");
    const { subagentRuns } = await import("../subagents/registry/subagent-registry-memory.js");
    const entry = subagentRuns.get(runId);
    if (
      !entry ||
      pendingDescendantReview(entry, result.status === "ok") ||
      params.signal?.aborted
    ) {
      return accepted();
    }
    acknowledgeInline = () =>
      acknowledgeSubagentResultForRequesterTurn({
        runId,
        requesterSessionKey,
        requesterAgentId,
        requesterTurnRunId,
        assertCurrent: () => params.signal?.throwIfAborted(),
      });
    const endedAt = result.endedAt ?? Date.now();
    readCommandNotice = () => {
      const commands = describeReadyEndedSubagentCommands(entry, endedAt);
      return commands
        ? wrapPromptDataBlock({ label: "Commands left behind", text: commands })
        : undefined;
    };
  }
  if (result.missingScope) {
    return finishInline(
      jsonResult({
        runId,
        status: "accepted",
        sessionKey: replyContext.displayKey,
        targetDisposition: start.targetDisposition,
        delivery: { status: "skipped" },
        replyWait: {
          status: "unavailable",
          reason:
            "The message was delivered, but this session cannot wait for the target's reply. Do not send it again; read the reply later with sessions_history for this sessionKey.",
        },
      }),
    );
  }
  if (result.status === "timeout" || result.status === "error") {
    return finishInline(
      jsonResult({
        runId,
        status: result.status,
        error: [
          result.error ?? (result.status === "timeout" ? "agent run timed out" : "agent error"),
          readCommandNotice?.(),
        ]
          .filter(Boolean)
          .join("\n\n"),
        sentBeforeError: true,
        sessionKey: replyContext.displayKey,
      }),
    );
  }
  const reply = await resolveSessionsSendReply(result, {
    runId,
    sessionKey: acceptedTargetSessionKey,
    agentId: replyContext.targetAgentId,
    callGateway: replyContext.callGateway,
  });
  const response = sendReplyResult(
    { runId, sessionKey: replyContext.displayKey },
    { ...result, ...reply },
  );
  const commandNotice = readCommandNotice?.();
  if (!commandNotice) {
    return finishInline(response, { ...result, ...reply });
  }
  const details = response.details;
  return finishInline(
    jsonResult(
      details.status === "no_reply"
        ? { ...details, message: [details.message, commandNotice].join("\n\n") }
        : { ...details, note: [details.note, commandNotice].filter(Boolean).join("\n\n") },
    ),
    { ...result, ...reply },
  );
}

export async function finishSessionsSendReply({
  selfCustody,
  ...params
}: Omit<Parameters<typeof readSessionsSendReply>[0], "takeSelfCustody"> & {
  selfCustody?: SelfReplyCustody;
}) {
  let held = selfCustody;
  try {
    return await readSessionsSendReply({
      ...params,
      takeSelfCustody: () => {
        held = undefined;
        return selfCustody;
      },
    });
  } finally {
    held?.release();
    params.owedReply?.release();
  }
}
