import type { AgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.types.js";
import { hasVisibleAgentPayload } from "../../agents/embedded-agent-runner/message-visibility.js";
import { createMissingReplyNotice, type ReplyExpectation } from "../../agents/reply-completion.js";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import { collectReplyMediaEntries } from "../../infra/outbound/reply-media-entries.js";
import { resolveOutboundMediaUrls } from "../../infra/outbound/reply-payload-parts.js";
import { renderMessagePresentationFallbackText } from "../../interactive/payload.js";
import {
  markReplyOperationUserReplyAccepted,
  readReplyOperationAcceptedUserReply,
} from "../../sessions/reply-operation-accepted-reply.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { formatSystemTurnPrompt } from "../../sessions/system-turn-prompt.js";
import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";
import {
  getReplyPayloadMetadata,
  hasReplyPayloadSpeechContent,
  isReplyPayloadTerminalContent,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { isStrandedPrivateMessageToolFinal } from "./private-message-tool-final.js";
import type { FollowupRun } from "./queue/types.js";
import { expireSkillLibraryAuthoring } from "./transcript-followup-run.js";

const STRANDED_REPLY_RETRY_MARKER = "stranded-reply-retry";

type StrandedReplyRecovery =
  | { kind: "none" }
  | { kind: "retry"; run: FollowupRun }
  | { kind: "diagnostic"; payload: ReplyPayload };

export function resolveStrandedReplyRecovery(params: {
  replyExpectation: ReplyExpectation;
  terminalReply?: AgentRunTerminalReplySnapshot;
  intentionalEmptyReply?: boolean;
  base: FollowupRun;
  replyOperation?: ReplyOperation;
  payloads: readonly ReplyPayload[];
  finalText: string;
  sourceReplyDeliveryMode: SourceReplyDeliveryMode | undefined;
  sendPolicyDenied: boolean;
  successfulSourceReplyDelivery: boolean;
  isRoomEvent: boolean;
}): StrandedReplyRecovery {
  const retainedPayloads = params.intentionalEmptyReply
    ? params.payloads.filter(
        (payload) =>
          getReplyPayloadMetadata(payload)?.precedingInputAnswer === true &&
          hasVisibleAgentPayload(
            { payloads: [payload] },
            { requireTerminalContent: true, includeErrorPayloads: false },
          ),
      )
    : [];
  if (
    !isStrandedPrivateMessageToolFinal({
      ...params,
      // A quiet current input does not settle an undelivered earlier answer.
      intentionalEmptyReply: params.intentionalEmptyReply && retainedPayloads.length === 0,
    }) ||
    params.payloads.some(
      (payload) =>
        (isReplyPayloadTerminalContent(payload) || payload.isError === true) &&
        getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression === true,
    )
  ) {
    return { kind: "none" };
  }
  if (params.base.strandedReplyRetry === true) {
    return {
      kind: "diagnostic",
      payload: createMissingReplyNotice(),
    };
  }
  const prompt = buildStrandedReplyRetryPrompt(params.finalText, retainedPayloads);
  if (!prompt) {
    return { kind: "diagnostic", payload: createMissingReplyNotice() };
  }
  const acceptedUserReply = readReplyOperationAcceptedUserReply(params.replyOperation);
  const onOperationAdmitted = params.base.run.onOperationAdmitted;
  return {
    kind: "retry",
    run: {
      ...params.base,
      prompt,
      summaryLine: STRANDED_REPLY_RETRY_MARKER,
      strandedReplyRetry: true,
      disableCollectBatching: true,
      toolsAllow: isRuntimeToolAllowed("message", params.base.toolsAllow) ? ["message"] : [],
      transcriptPrompt: undefined,
      userTurnTranscriptRecorder: undefined,
      currentInboundContext: undefined,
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

function buildStrandedReplyRetryPrompt(
  finalText: string,
  retainedPayloads: ReplyPayload[],
): string | undefined {
  const replies = retainedPayloads.flatMap((payload) => {
    const text = renderMessagePresentationFallbackText({
      text: payload.text,
      presentation: payload.presentation
        ? {
            title: payload.presentation.title,
            blocks: payload.presentation.blocks.filter(
              (block) => block.type !== "buttons" && block.type !== "select",
            ),
          }
        : undefined,
    });
    const mediaUrls = resolveOutboundMediaUrls(payload);
    const mediaEntries = collectReplyMediaEntries(payload, mediaUrls);
    const attachments = payload.attachments?.flatMap((attachment) => {
      const media =
        attachment.path ??
        attachment.url ??
        attachment.mediaUrl ??
        attachment.filePath ??
        mediaEntries.find((entry) => entry.attachment === attachment)?.url;
      return media
        ? [{ media, type: attachment.type, name: attachment.name, mimeType: attachment.mimeType }]
        : [];
    });
    const location = payload.location;
    const hasAudio = attachments?.some(
      (attachment) => attachment.type === "audio" || attachment.mimeType?.startsWith("audio/"),
    );
    if (hasReplyPayloadSpeechContent(payload) && !hasAudio) {
      return [];
    }
    // Channel actions and delivery capabilities belong to the delivery owner.
    const reply = {
      text: text || undefined,
      mediaUrls: mediaUrls.length ? mediaUrls : undefined,
      attachments: attachments?.length ? attachments : undefined,
      location: location
        ? {
            latitude: location.latitude,
            longitude: location.longitude,
            accuracy: location.accuracy,
            name: location.name,
            address: location.address,
          }
        : undefined,
      asVoice: payload.audioAsVoice || undefined,
    };
    return reply.text || reply.mediaUrls || reply.attachments || reply.location ? [reply] : [];
  });
  if (retainedPayloads.length !== replies.length) {
    return undefined;
  }
  const previousReply =
    replies.length > 0
      ? `Your retained earlier reply content was: ${JSON.stringify(replies)}. Send retained replies sequentially. Use final: false for intermediate sends and final: true only on the last send after all retained replies are delivered. `
      : `Your reply text was: "${finalText}". `;
  return formatSystemTurnPrompt(
    `Your previous reply was not delivered because you did not call message(action=send). ` +
      previousReply +
      `If the user should see a reply, send it now with message(action=send). ` +
      `If no reply is needed, answer exactly NO_REPLY.`,
  );
}
