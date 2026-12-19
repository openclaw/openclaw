import { asOptionalRecord as transcriptEventRecord } from "@openclaw/normalization-core/record-coerce";
import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ReplyDispatchOperation } from "../../auto-reply/reply/reply-dispatcher.types.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-accessor.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../config/sessions/session-message-rewrite.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import type { SessionLifecycleRevisionExpectation } from "../../config/sessions/session-transcript-turn-lifecycle.types.js";
import { withSessionTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import { createOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { isToolHistoryBlockType } from "../chat-display-projection.canvas.js";
import { isAssistantInternalReasoningContentType } from "../chat-display-projection.helpers.js";
import { projectChatDisplayMessage } from "../chat-display-projection.js";
import {
  attachManagedOutgoingMediaToMessage,
  removeManagedOutgoingMediaBlocks,
} from "../managed-image-attachments.js";
import {
  hasAssistantDisplayMediaContent,
  type AssistantDisplayContentBlock,
  type AssistantDisplayMediaBySource,
} from "./chat-assistant-content.js";
import { prepareWebchatReplyMediaForDisplay } from "./chat-reply-media.js";
import { readChatSendReplyPayload } from "./chat-send-command-replies.js";
import {
  buildAssistantDisplayRewrite,
  enrichAssistantTranscriptMediaForRun,
  publishAssistantTranscriptRewrite,
  type ResolvedAssistantTranscriptScope,
} from "./chat-transcript-persistence.js";
import {
  planAssistantTranscriptMedia,
  readCommittedCliReplyMediaOwners,
  type AssistantTranscriptMediaGroup,
} from "./chat-transcript-source-reply-owner.js";

export async function rewriteAssistantTranscriptMessageById(params: {
  messageId: string;
  runId: string;
  content: AssistantDisplayContentBlock[];
  mediaBySource?: AssistantDisplayMediaBySource;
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

type SourceMediaSettlement = Omit<
  Parameters<typeof enrichAssistantTranscriptMediaForRun>[0],
  "onMessageRewritten" | "source"
> & {
  source: Parameters<typeof enrichAssistantTranscriptMediaForRun>[0]["source"];
  assertCurrent: () => void;
  abortSignal?: AbortSignal;
};

type CommittedMediaSettlement = (
  | Parameters<typeof rewriteAssistantTranscriptMessageById>[0]
  | SourceMediaSettlement
) & { attachBlocks?: AssistantDisplayContentBlock[] };

export async function settleCommittedAssistantMedia(params: CommittedMediaSettlement) {
  if ("source" in params) {
    let retained = false;
    let displayContent: AssistantDisplayContentBlock[] = [];
    let generation: string | undefined;
    try {
      params.abortSignal?.throwIfAborted();
      const rewritten = await withSessionTranscriptWriteAssertion(
        params.scope,
        params.assertCurrent,
        () =>
          enrichAssistantTranscriptMediaForRun({
            ...params,
            onMessageRewritten: (message, rewrittenGeneration) => {
              retained = true;
              generation = rewrittenGeneration;
              displayContent = readVisibleDisplayContent(message);
            },
          }),
      );
      if (!rewritten) {
        throw new Error("WebChat final media has no owning assistant transcript message");
      }
      retained = true;
      if (
        params.attachBlocks?.some(
          (block) =>
            block.type === "image" ||
            block.type === "audio" ||
            block.type === "video" ||
            block.type === "attachment",
        ) &&
        !(await attachManagedOutgoingMediaToMessage({
          messageId: rewritten.messageId,
          blocks: params.attachBlocks,
        }))
      ) {
        throw new Error("WebChat final media ownership could not be persisted");
      }
      await publishAssistantTranscriptRewrite({
        scope: params.scope,
        readSource: params.readSource,
        rewritten: [rewritten],
      });
      return { ...rewritten, generation, displayContent };
    } catch (error) {
      retained ||= hasSqliteWorkerOutcomeUnknown(error);
      throw error;
    } finally {
      if (!retained && params.attachBlocks) {
        await removeManagedOutgoingMediaBlocks({ blocks: params.attachBlocks, messageId: null });
      }
    }
  }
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

type BindMediaSettlement<T> = T extends SourceMediaSettlement
  ? Omit<T, "expectedLifecycleRevision">
  : T extends unknown
    ? Omit<T, "runId" | "expectedLifecycleRevision">
    : never;

export type BoundCommittedMediaSettlement = (
  settlement: BindMediaSettlement<CommittedMediaSettlement>,
) => Promise<{ messageId: string; displayContent: AssistantDisplayContentBlock[] } | null>;

export async function settleAssistantTranscriptMediaGroups(params: {
  groups: readonly AssistantTranscriptMediaGroup[];
  runId: string;
  mediaScope: Parameters<typeof prepareWebchatReplyMediaForDisplay>[0]["scope"];
  scope: ResolvedAssistantTranscriptScope;
  settle: BoundCommittedMediaSettlement;
  abortSignal?: AbortSignal;
}) {
  const rows = new Map<string, AssistantDisplayContentBlock[]>();
  const payloadRows = new Map<ReplyPayload, Set<string>>();
  for (const group of params.groups) {
    let row: Awaited<ReturnType<BoundCommittedMediaSettlement>> | undefined;
    if (group.plan.length) {
      const { persistedAssistantContent: content, mediaBySource } =
        await prepareWebchatReplyMediaForDisplay({
          scope: params.mediaScope,
          storePath: params.scope.storePath,
          inputs: group.plan.map((plan) => ({ kind: "prepared", plan })),
          abortSignal: params.abortSignal,
          includeSensitiveMedia: false,
          includeSensitiveDisplay: false,
        });
      if (!content || !hasAssistantDisplayMediaContent(content)) {
        throw new Error("WebChat final media could not be prepared");
      }
      const settled = await params.settle({
        runId: params.runId,
        scope: params.scope,
        readSource: params.mediaScope.readSource,
        source: group.source,
        content,
        mediaBySource,
        responseUsageLine: group.responseUsageLine,
        mediaUrls: group.plan.flatMap((entry) => entry.parts.mediaUrls),
        assertCurrent: params.mediaScope.assertCurrent,
        abortSignal: params.abortSignal,
        attachBlocks: content,
      });
      if (!settled) {
        await removeManagedOutgoingMediaBlocks({ blocks: content, messageId: null });
        throw new Error("WebChat final media has no owning assistant transcript message");
      }
      row = settled;
    } else if (group.source) {
      row = {
        messageId: group.source.anchor.entryId,
        displayContent: readVisibleDisplayContent(group.source.message),
      };
    }
    if (row) {
      rows.set(row.messageId, row.displayContent);
      for (const payload of group.payloads) {
        let ids = payloadRows.get(payload);
        if (!ids) {
          ids = new Set();
          payloadRows.set(payload, ids);
        }
        ids.add(row.messageId);
      }
    }
  }
  const seen = new Set<string>();
  return new Map<ReplyPayload, AssistantDisplayContentBlock[]>(
    [...payloadRows].map(([payload, ids]) => [
      payload,
      [...ids].flatMap((id) => {
        if (seen.has(id)) {
          return [];
        }
        seen.add(id);
        return rows.get(id) ?? [];
      }),
    ]),
  );
}

export function isCommittedCliMediaPayload(payload: ReplyPayload) {
  const metadata = getReplyPayloadMetadata(payload);
  return Boolean(
    metadata?.assistantTranscriptOwned &&
    metadata.assistantTranscriptSource &&
    metadata.assistantTranscriptStructuredMediaUrls !== undefined &&
    !metadata.sourceReplyTranscriptMirror &&
    !payload.ttsSupplement &&
    payload.sensitiveMedia !== true &&
    (payload.mediaUrl || payload.mediaUrls?.length),
  );
}

export async function settleCliAssistantTranscriptMedia(params: {
  inputs: readonly ReplyDispatchOperation[];
  runId: string;
  scope: ResolvedAssistantTranscriptScope;
  mediaScope: Parameters<typeof prepareWebchatReplyMediaForDisplay>[0]["scope"];
  settle: BoundCommittedMediaSettlement;
  abortSignal?: AbortSignal;
}) {
  const plan = params.inputs.flatMap((input, sourceIndex) =>
    (input.kind === "prepared"
      ? [input.plan]
      : createOutboundPayloadPlan([readChatSendReplyPayload(input)])
    ).map((entry) => Object.assign({}, entry, { sourceIndex })),
  );
  const owners = await readCommittedCliReplyMediaOwners({
    scope: params.scope,
    payloads: plan.map(({ payload }) => payload),
    runId: params.runId,
    abortSignal: params.abortSignal,
    assertCurrent: params.mediaScope.assertCurrent,
  });
  if (plan.some(({ payload }) => !owners.has(payload))) {
    throw new Error("WebChat CLI media source is no longer available");
  }
  const settled = await settleAssistantTranscriptMediaGroups({
    ...params,
    groups: planAssistantTranscriptMedia({ plan, owners }),
  });
  const result = new Map<ReplyDispatchOperation, AssistantDisplayContentBlock[]>(
    params.inputs.map((input) => [input, []]),
  );
  for (const entry of plan) {
    const input = params.inputs[entry.sourceIndex];
    if (input) {
      result.get(input)?.push(...(settled.get(entry.payload) ?? []));
    }
  }
  return result;
}
