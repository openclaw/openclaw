import { asOptionalRecord as transcriptEventRecord } from "@openclaw/normalization-core/record-coerce";
import type { ReplyPayloadDeliveryHookTextEdit } from "../../auto-reply/reply-payload.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-accessor.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../config/sessions/session-message-rewrite.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import type { SessionLifecycleRevisionExpectation } from "../../config/sessions/session-transcript-turn-lifecycle.types.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { isToolHistoryBlockType } from "../chat-display-projection.canvas.js";
import { isAssistantInternalReasoningContentType } from "../chat-display-projection.helpers.js";
import { projectChatDisplayMessage } from "../chat-display-projection.js";
import { attachManagedOutgoingMediaToMessage } from "../managed-image-attachments.js";
import type {
  AssistantDisplayContentBlock,
  AssistantDisplayMediaBySource,
} from "./chat-assistant-content.js";
import {
  buildAssistantDisplayRewrite,
  publishAssistantTranscriptRewrite,
  type ResolvedAssistantTranscriptScope,
} from "./chat-transcript-persistence.js";

export async function rewriteAssistantTranscriptMessageById(params: {
  messageId: string;
  runId: string;
  content: AssistantDisplayContentBlock[];
  mediaBySource?: AssistantDisplayMediaBySource;
  preservedDeliveryCaptions?: ReadonlySet<AssistantDisplayContentBlock>;
  deliveryCaptionEdited?: boolean;
  deliveryCaptionEdit?: Readonly<ReplyPayloadDeliveryHookTextEdit>;
  responsePrefix?: string;
  responseUsageLine?: string;
  mediaUrls: readonly string[];
  expectedLifecycleRevision: SessionLifecycleRevisionExpectation;
  scope: ResolvedAssistantTranscriptScope;
  assertCurrent: () => void;
  abortSignal?: AbortSignal;
}): Promise<{
  generation: string;
  messageId: string;
  displayContent: AssistantDisplayContentBlock[];
} | null> {
  await waitForSessionTranscriptProjection(params.scope, params.abortSignal);
  params.assertCurrent();
  const anchor = await readActiveTranscriptEntryAnchorAsync({
    ...params.scope,
    entryId: params.messageId,
  });
  params.assertCurrent();
  if (!anchor) {
    return null;
  }
  let rewrittenMessage: Record<string, unknown> | undefined;
  const rewritten = await rewritePreparedTranscriptMessageAtAnchor(
    anchor,
    (value) => {
      const message = transcriptEventRecord(value);
      if (message?.role !== "assistant" || readSessionTranscriptRunId(message) !== params.runId) {
        return undefined;
      }
      rewrittenMessage = buildAssistantDisplayRewrite({
        message,
        displayContent: params.content,
        mediaBySource: params.mediaBySource,
        preservedDeliveryCaptions: params.preservedDeliveryCaptions,
        deliveryCaptionEdited: params.deliveryCaptionEdited,
        deliveryCaptionEdit: params.deliveryCaptionEdit,
        responsePrefix: params.responsePrefix,
        responseUsageLine: params.responseUsageLine,
        managedMediaUrls: params.mediaUrls,
        retainOriginalText: true,
      });
      return rewrittenMessage;
    },
    {
      active: "sequence",
      expectedEntry: { lifecycleRevision: params.expectedLifecycleRevision },
      assertCurrent: params.assertCurrent,
      assertNativeCurrent: params.assertCurrent,
    },
  );
  return rewritten && rewrittenMessage
    ? {
        generation: rewritten.generation,
        messageId: params.messageId,
        displayContent: readVisibleDisplayContent(rewrittenMessage),
      }
    : null;
}

function readVisibleDisplayContent(message: Record<string, unknown>) {
  const content = projectChatDisplayMessage(message, {
    resolveCronJobName: () => undefined,
  })?.content;
  return (Array.isArray(content) ? content : []).filter(
    (block): block is AssistantDisplayContentBlock =>
      transcriptEventRecord(block) !== undefined &&
      !isAssistantInternalReasoningContentType(block.type) &&
      !isToolHistoryBlockType(block.type),
  );
}

export async function settleCommittedAssistantMedia(
  params: Parameters<typeof rewriteAssistantTranscriptMessageById>[0] & {
    attachBlocks?: AssistantDisplayContentBlock[];
  },
) {
  const { attachBlocks, ...rewrite } = params;
  const rewritten = await rewriteAssistantTranscriptMessageById(rewrite);
  if (!rewritten) {
    return null;
  }
  if (attachBlocks?.length) {
    await attachManagedOutgoingMediaToMessage({
      messageId: rewritten.messageId,
      blocks: attachBlocks,
    });
  }
  await publishAssistantTranscriptRewrite({ scope: params.scope, rewritten: [rewritten] });
  return rewritten;
}

export type BoundCommittedMediaSettlement = (
  settlement: Pick<
    Parameters<typeof settleCommittedAssistantMedia>[0],
    | "messageId"
    | "content"
    | "mediaBySource"
    | "preservedDeliveryCaptions"
    | "deliveryCaptionEdited"
    | "deliveryCaptionEdit"
    | "responsePrefix"
    | "responseUsageLine"
    | "mediaUrls"
    | "scope"
    | "assertCurrent"
    | "abortSignal"
    | "attachBlocks"
  >,
) => Promise<{ messageId: string; displayContent: AssistantDisplayContentBlock[] } | null>;
