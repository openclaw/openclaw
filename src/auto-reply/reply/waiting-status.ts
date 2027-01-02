import type { AcceptedSessionSpawn } from "../../agents/accepted-session-spawn.js";
import { listOwnedYieldWaits } from "../../agents/bash-process-registry.js";
import { adoptExecProgressDraft } from "../../agents/exec-progress-draft.js";
import { adoptMediaGenerationProgressDraft } from "../../agents/media-generation-activity.js";
import { isRequiredReplyExpectation, type ReplyCompletion } from "../../agents/reply-completion.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  SubagentRegistryWriteError,
} from "../../agents/subagents/registry/subagent-registry-persistence.js";
import {
  endProgressDraft,
  type ProgressContinuationCapability,
  type ProgressContinuationDraft,
} from "../../channels/progress-continuation.js";
import { logVerbose } from "../../globals.js";
import { hasUnansweredSteeredUserInput } from "../../sessions/reply-operation-steered-input.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { isCurrentSessionControllerOperation } from "../../sessions/session-controller.identity.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { REALTIME_VOICE_AGENT_CONSULT_HANDOFF_TEXT } from "../../talk/agent-consult-tool.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import type { FinalizeReplyAgentRunInput } from "./agent-runner-result.types.js";
import type { InternalGetReplyOptions, PendingContinuationSettlement } from "./get-reply.types.js";
import { resolveReplyOperationAbortReason } from "./reply-operation-abort.js";

const STEERED_INPUT_WAITING_STATUS_TEXT =
  "Got your message. Still working on it; the result will follow.";
const COMMAND_WAITING_STATUS_TEXT =
  "A command is still running in the background; I’ll reply when it finishes.";

export function resolveWaitingStatusText(params: {
  mediaContinuation?: boolean;
  talkConsultContinuation?: boolean;
  yieldAcknowledgment?: string;
  yielded?: boolean;
  runId: string;
  steeredInputUnanswered?: boolean;
}): string | undefined {
  return (
    params.yieldAcknowledgment?.trim() ||
    (params.mediaContinuation
      ? "I’m continuing this work and will send the result when it is ready."
      : params.steeredInputUnanswered
        ? STEERED_INPUT_WAITING_STATUS_TEXT
        : params.yielded && listOwnedYieldWaits(params.runId).length > 0
          ? COMMAND_WAITING_STATUS_TEXT
          : params.talkConsultContinuation
            ? REALTIME_VOICE_AGENT_CONSULT_HANDOFF_TEXT
            : undefined)
  );
}

export function buildWaitingStatusPayload(params: {
  completion: ReplyCompletion;
  continuationPending?: boolean;
  mediaContinuation?: boolean;
  talkConsultContinuation?: boolean;
  yieldAcknowledgment?: string;
  yielded?: boolean;
  runId: string;
  hasVisibleMessageDelivery: boolean;
  steeredInputUnanswered?: boolean;
}): ReplyPayload | undefined {
  const text = resolveWaitingStatusText(params);
  if (
    !isRequiredReplyExpectation(params.completion.expectation) ||
    params.completion.outcome !== "pending" ||
    (!params.yielded && !params.continuationPending) ||
    (params.hasVisibleMessageDelivery && !params.steeredInputUnanswered) ||
    !text
  ) {
    return undefined;
  }
  return setReplyPayloadMetadata(
    { text },
    {
      deliverDespiteSourceReplySuppression: true,
      continuationStatus: true,
    },
  );
}

function shareProgressDraft(
  draft: ProgressContinuationDraft,
  owners: readonly ProgressContinuationCapability["adopt"][],
): boolean {
  const [soleOwner, ...otherOwners] = owners;
  if (soleOwner && otherOwners.length === 0) {
    return soleOwner(draft);
  }
  let holders = owners.length;
  let adopted = false;
  let failure: string | undefined;
  const release = () => {
    holders--;
    if (holders === 0 && adopted) {
      endProgressDraft(draft, failure);
    }
  };
  const shared: ProgressContinuationDraft = {
    push: (item) => draft.push(item),
    retire: release,
    fail: (text) => {
      failure ??= text;
      release();
    },
  };
  for (const adopt of owners) {
    if (adopt(shared)) {
      adopted = true;
    } else {
      release();
    }
  }
  return adopted;
}

export async function attachWaitingStatusProgressContinuation(params: {
  payload?: ReplyPayload;
  adoptContinuationProgressDraft?: InternalGetReplyOptions["adoptContinuationProgressDraft"];
  runId: string;
  acceptedSessionSpawns?: readonly AcceptedSessionSpawn[];
  mediaRequester?: { sessionKey: string; agentId?: string };
  operation: ReplyOperation;
}): Promise<void> {
  const { acceptedSessionSpawns, mediaRequester, operation } = params;
  if (hasUnansweredSteeredUserInput(operation)) {
    return;
  }
  const owners: ProgressContinuationCapability["adopt"][] = [];
  if (mediaRequester) {
    owners.push((draft) =>
      adoptMediaGenerationProgressDraft(mediaRequester.sessionKey, mediaRequester.agentId, draft),
    );
  } else {
    if (acceptedSessionSpawns?.some((spawn) => spawn.expectsCompletionMessage === true)) {
      const { adoptSubagentProgressDraft } =
        await import("../../agents/subagents/registry/subagent-progress-draft.js");
      owners.push((draft) => adoptSubagentProgressDraft(acceptedSessionSpawns, draft));
    }
    if (listOwnedYieldWaits(params.runId).length > 0) {
      owners.push((draft) => adoptExecProgressDraft(params.runId, draft));
    }
  }
  if (owners.length === 0) {
    return;
  }
  let open = true;
  const progressContinuation: ProgressContinuationCapability = {
    adopt: (draft) =>
      open &&
      resolveReplyOperationAbortReason(operation) === undefined &&
      shareProgressDraft(draft, owners),
    close: () => {
      open = false;
    },
  };
  if (params.payload) {
    setReplyPayloadMetadata(params.payload, { progressContinuation });
  } else {
    try {
      await params.adoptContinuationProgressDraft?.(progressContinuation.adopt);
    } catch {
      logVerbose("channel silent progress handoff failed; continuing reply settlement");
    } finally {
      progressContinuation.close();
    }
  }
}

export async function prepareWaitingStatusContinuation(params: {
  context: Pick<
    FinalizeReplyAgentRunInput,
    | "execution"
    | "followupRun"
    | "opts"
    | "replyOperation"
    | "runId"
    | "runtimePolicySessionKey"
    | "sessionKey"
  >;
  payload?: ReplyPayload;
  adoptContinuationProgressDraft?: InternalGetReplyOptions["adoptContinuationProgressDraft"];
  owner?: {
    stateContext: OpenClawStateWorkerContext;
    operationKey: string;
    operationSessionId: string;
  };
}): Promise<void> {
  const { context, payload, owner, adoptContinuationProgressDraft } = params;
  const {
    execution,
    followupRun,
    opts,
    replyOperation,
    runId,
    runtimePolicySessionKey,
    sessionKey,
  } = context;
  const acceptedSessionSpawns = execution.result.acceptedSessionSpawns;
  const mediaSessionKey =
    execution.result.meta?.continuationPending === true && !owner
      ? (runtimePolicySessionKey ?? sessionKey ?? followupRun.run.sessionKey)
      : undefined;
  if (payload || (!owner && adoptContinuationProgressDraft)) {
    await attachWaitingStatusProgressContinuation({
      payload,
      adoptContinuationProgressDraft,
      runId,
      acceptedSessionSpawns,
      mediaRequester: mediaSessionKey
        ? { sessionKey: mediaSessionKey, agentId: followupRun.run.agentId }
        : undefined,
      operation: replyOperation,
    });
  }
  if (!owner) {
    return;
  }
  const requesterSessionKey = sessionKey ?? followupRun.run.sessionKey;
  if (!requesterSessionKey || !acceptedSessionSpawns?.length) {
    throw new Error("accepted continuation status could not be prepared for delivery");
  }
  const { stateContext, operationKey, operationSessionId } = owner;
  const assertRequesterCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    if (
      !isCurrentSessionControllerOperation(replyOperation) ||
      replyOperation.key !== operationKey ||
      replyOperation.sessionId !== operationSessionId
    ) {
      throw new Error("Requester continuation lost its original reply operation");
    }
  };
  assertRequesterCurrent();
  let settlementPromise: Promise<void> | undefined;
  const settlement: PendingContinuationSettlement = {
    settle: (statusDelivered) =>
      (settlementPromise ??= (async () => {
        try {
          assertRequesterCurrent();
          const { settleRequesterAfterSessionSpawns } =
            await import("../../agents/subagents/registry/subagent-registry.js");
          assertRequesterCurrent();
          const requesterYielded =
            statusDelivered && resolveReplyOperationAbortReason(replyOperation) === undefined;
          const transferred = await settleRequesterAfterSessionSpawns({
            requesterSessionKey,
            requesterAgentId: followupRun.run.agentId,
            requesterTurnRunId: runId,
            acceptedSessionSpawns,
            requesterYielded,
            stateContext,
            assertCurrent: assertRequesterCurrent,
          });
          if (!transferred) {
            throw new Error("accepted continuation children could not transfer terminal delivery");
          }
          try {
            assertRequesterCurrent();
            if (!payload && requesterYielded && adoptContinuationProgressDraft) {
              await attachWaitingStatusProgressContinuation({
                adoptContinuationProgressDraft,
                runId,
                acceptedSessionSpawns,
                operation: replyOperation,
              });
            }
          } catch (error) {
            throw new SubagentRegistryWriteError("committed", error, "published");
          }
        } finally {
          if (payload) {
            getReplyPayloadMetadata(payload)?.progressContinuation?.close();
          }
        }
      })().catch((error: unknown) => {
        if (!(error instanceof SubagentRegistryWriteError) || error.outcome === "not-committed") {
          settlementPromise = undefined;
        }
        throw error;
      })),
  };
  opts?.onPendingContinuation?.(settlement);
}
