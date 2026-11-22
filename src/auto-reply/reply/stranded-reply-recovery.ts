import type { AgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.types.js";
import {
  createMissingReplyNotice,
  resolveReplyExpectation,
} from "../../agents/reply-completion.js";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  markReplyOperationUserReplyAccepted,
  readReplyOperationAcceptedUserReply,
} from "../../sessions/reply-operation-accepted-reply.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { formatSystemTurnPrompt } from "../../sessions/system-turn-prompt.js";
import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";
import { getReplyPayloadMetadata, isReplyPayloadTerminalContent } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { isStrandedPrivateMessageToolFinal } from "./private-message-tool-final.js";
import type { FollowupRun } from "./queue/types.js";
import { expireSkillLibraryAuthoring } from "./transcript-followup-run.js";

const STRANDED_REPLY_RETRY_MARKER = "stranded-reply-retry";

type StrandedReplyRecovery =
  | { kind: "none" }
  | { kind: "kept-private" }
  | { kind: "retry"; run: FollowupRun }
  | { kind: "diagnostic"; payload: ReplyPayload };

/** Resolve the one allowed recovery action for a final that missed source delivery. */
export function resolveStrandedReplyRecovery(params: {
  cfg: OpenClawConfig;
  base: FollowupRun;
  /** The operation's accepted person reply survives the run that accepted it. */
  replyOperation?: ReplyOperation;
  payloads: readonly ReplyPayload[];
  finalText: string;
  terminalReply?: AgentRunTerminalReplySnapshot;
  sourceReplyDeliveryMode: SourceReplyDeliveryMode | undefined;
  sendPolicyDenied: boolean;
  successfulSourceReplyDelivery: boolean;
  isRoomEvent: boolean;
}): StrandedReplyRecovery {
  // Host-owned payloads can still be awaiting transport when completion bookkeeping runs.
  if (
    !isStrandedPrivateMessageToolFinal({
      ...params,
      replyExpectation: resolveReplyExpectation({
        ...params.base.run,
        replyOperation: params.replyOperation,
        scheduledAutomation: params.base.run.scheduledAutomation !== undefined,
      }),
    }) ||
    params.payloads.some(
      (payload) =>
        (isReplyPayloadTerminalContent(payload) || payload.isError === true) &&
        getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression === true,
    )
  ) {
    return { kind: "none" };
  }
  // Operator opted out: the final stays private, with no recovery turn or chat notice.
  if (params.cfg.messages?.strandedReplyRecovery === "off") {
    return { kind: "kept-private" };
  }
  if (params.base.strandedReplyRetry === true) {
    return {
      kind: "diagnostic",
      payload: createMissingReplyNotice(),
    };
  }
  const acceptedUserReply = readReplyOperationAcceptedUserReply(params.replyOperation);
  const onOperationAdmitted = params.base.run.onOperationAdmitted;
  return {
    kind: "retry",
    run: {
      ...params.base,
      prompt: buildStrandedReplyRetryPrompt(params.finalText),
      summaryLine: STRANDED_REPLY_RETRY_MARKER,
      strandedReplyRetry: true,
      disableCollectBatching: true,
      toolsAllow: isRuntimeToolAllowed("message", params.base.toolsAllow) ? ["message"] : [],
      transcriptPrompt: undefined,
      userTurnTranscriptRecorder: undefined,
      currentInboundContext: undefined,
      // Internally generated system turn: the client turn's lifecycle (gateway cancel
      // identity) completes with the parent run. turnAdoptionLifecycle is one-shot
      // WeakSet-tracked, so a shared object would be double-owned and free cancel
      // while the retry still runs.
      turnAdoptionLifecycle: undefined,
      replyOperationRunStates: undefined,
      run: {
        ...params.base.run,
        sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
        suppressNextUserMessagePersistence: true,
        skillLibraryAuthoring: expireSkillLibraryAuthoring(
          params.base.run.skillLibraryAuthoring,
          "Skill authoring is unavailable while retrying an undelivered reply. Send a fresh message requesting the change.",
        ),
        // The retry runs in a new operation; it still owes the person who joined this one.
        ...(acceptedUserReply
          ? {
              onOperationAdmitted: (operation: ReplyOperation) => {
                onOperationAdmitted?.(operation);
                markReplyOperationUserReplyAccepted(operation, acceptedUserReply);
              },
            }
          : {}),
      },
    },
  };
}

function buildStrandedReplyRetryPrompt(finalText: string): string {
  return formatSystemTurnPrompt(
    `Your previous reply was not delivered because you did not call message(action=send). ` +
      `Your reply text was: "${finalText}". ` +
      `If the user should see a reply, send it now with message(action=send). ` +
      `If no reply is needed, answer exactly NO_REPLY.`,
  );
}
