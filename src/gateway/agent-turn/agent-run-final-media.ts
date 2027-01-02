import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { getRuntimeConfig } from "../../config/io.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import {
  attachManagedOutgoingMediaToMessage,
  removeManagedOutgoingMediaBlocks,
} from "../managed-image-attachments.js";
import { hasAssistantDisplayMediaContent } from "../server-methods/chat-assistant-content.js";
import {
  captureWebchatReplyMediaAuthority,
  prepareWebchatReplyMediaForDisplay,
} from "../server-methods/chat-reply-media.js";
import type { createAssistantCommentaryMediaCustody } from "../server-methods/chat-send-commentary-media.js";
import {
  enrichAssistantTranscriptMediaForRun,
  publishAssistantTranscriptRewrite,
} from "../server-methods/chat-transcript-persistence.js";
import { readCommittedSourceReplyContent } from "../server-methods/chat-transcript-source-reply-owner.js";
import { withGatewaySessionEntry } from "../session-utils-store.js";
import {
  capturePlacementReplicaRead,
  prepareSessionPlacementRead,
} from "../worker-environments/placement-turn-authority.js";

export async function finalizeAgentRunMedia(
  params: Omit<
    Parameters<typeof createAssistantCommentaryMediaCustody>[0],
    "logGateway" | "prepareAssistantTranscriptMessage"
  > & {
    logGateway: Parameters<typeof prepareWebchatReplyMediaForDisplay>[0]["logGateway"];
    options: Parameters<typeof selectSourceDeliverablePayloads>[1];
  },
  reply: NonNullable<
    Parameters<NonNullable<AgentCommandGatewayIngressOpts["beforeTerminalDelivery"]>>[0]
  >,
  candidates: OutboundPayloadPlan[],
): Promise<void> {
  const { options, session } = params;
  const visible = new Set(
    selectSourceDeliverablePayloads(
      candidates.map((entry) => entry.payload),
      options,
    ),
  );
  const plan = candidates.filter((entry) => visible.has(entry.payload));
  if (!plan.some(({ parts }) => parts.mediaUrls.length > 0)) {
    return;
  }
  const runId = params.getRunId();
  const assertCurrent = () => {
    params.abortSignal?.throwIfAborted();
    if (!params.isCurrent() || params.getRunId() !== runId) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
  };
  assertCurrent();
  let active = true;
  let predicate: ReturnType<typeof retainPreparedSessionEntryPredicate> | undefined;
  let releaseSource: (() => void) | undefined;
  let releasePlacement: (() => void) | undefined;
  let work: Promise<void> | undefined;
  const release = () => {
    active = false;
    predicate?.release();
    releaseSource?.();
    releasePlacement?.();
  };
  try {
    const state = captureOpenClawStateWorkerContext();
    const placement = await prepareSessionPlacementRead(
      state.admission.databasePath,
      reply.sessionId,
      async () => {
        const publish = capturePlacementReplicaRead(state.admission.identity);
        const records = await executeOpenClawStateWorker(state, {
          type: "workerPlacements.read",
          input: { sessionIds: [reply.sessionId] },
        });
        publish(records, [reply.sessionId]);
        return records[0];
      },
    );
    releasePlacement = placement.release;
    assertCurrent();
    const initialPlacement = placement.current();
    const prepared = await withGatewaySessionEntry(
      session.sessionKey,
      { agentId: session.agentId },
      (selected) => {
        assertCurrent();
        const source = selected.capturedReadSource;
        if (
          selected.storePath !== reply.storePath ||
          selected.entry?.sessionId !== reply.sessionId ||
          selected.entry.lifecycleRevision !== reply.lifecycleRevision ||
          !source ||
          typeof source.databaseIdentity !== "string"
        ) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
        const databaseIdentity = `file:${source.databaseIdentity}`;
        const { workerPermissions } = params;
        const scope = {
          ...session,
          workerPermissions,
          sessionEntry: workerPermissions
            ? { ...selected.entry, ...workerPermissions }
            : selected.entry,
          requesterContext: params.requesterContext,
          accountId: params.accountId,
        };
        const authority = captureWebchatReplyMediaAuthority(scope, initialPlacement);
        predicate = retainPreparedSessionEntryPredicate({
          databaseIdentity,
          sessionKey: selected.legacyKey ?? selected.canonicalKey,
          entry: selected.entry,
          matches: (_before, after) => authority.matches(after, initialPlacement),
        });
        releaseSource = registerOpenClawAgentDatabaseAsyncResource({
          agentId: source.agentId,
          path: source.path,
          revoke: () => {
            active = false;
          },
          close: async () => {
            active = false;
            await Promise.allSettled(work ? [work] : []);
          },
        });
        return {
          ...scope,
          readSource: source,
          workspace: authority.workspace,
          prepareRead: predicate.prepareRead,
          release,
          assertCurrent: () => {
            assertCurrent();
            assertExistingDatabaseIdentity(source.path, databaseIdentity, source.databaseBirthtime);
            if (
              !active ||
              !predicate?.isCurrent() ||
              !authority.matches(scope.sessionEntry, placement.current(), getRuntimeConfig())
            ) {
              throw new SessionTranscriptWriterClaimReboundError();
            }
          },
        };
      },
      session.cfg,
    );
    work = (async () => {
      const scope = {
        sessionKey: session.sessionKey,
        agentId: session.agentId,
        sessionId: reply.sessionId,
        storePath: reply.storePath,
      };
      const committedSourceContent = await Promise.all(
        plan.map(({ payload }) =>
          readCommittedSourceReplyContent({
            scope,
            payload,
            abortSignal: params.abortSignal,
            assertCurrent: prepared.assertCurrent,
          }),
        ),
      );
      prepared.assertCurrent();
      const uncommitted = plan.filter((_, index) => !committedSourceContent[index]);
      if (!uncommitted.some(({ parts }) => parts.mediaUrls.length > 0)) {
        return;
      }
      const runPayloads = reply.payloads.filter((payload) => {
        const meta = getReplyPayloadMetadata(payload);
        return !meta?.sourceReplyTranscriptMirror && meta?.precedingInputAnswer !== true;
      });
      const targetAssistantPayload = runPayloads.findLast(
        (payload) => getReplyPayloadMetadata(payload)?.assistantMessageIndex !== undefined,
      );
      const targetAssistantMessageIndex = targetAssistantPayload
        ? getReplyPayloadMetadata(targetAssistantPayload)?.assistantMessageIndex
        : undefined;
      const lastRunPayload = runPayloads.at(-1);
      const terminalPayloadOutsideMediaPlan =
        targetAssistantMessageIndex === undefined &&
        lastRunPayload !== undefined &&
        createStructuredOutboundPayloadPlan([lastRunPayload]).every(
          ({ parts }) => parts.mediaUrls.length === 0,
        );
      const targetOwnedEntries = terminalPayloadOutsideMediaPlan
        ? []
        : uncommitted.filter((entry) => {
            const meta = getReplyPayloadMetadata(entry.payload);
            return (
              !meta?.sourceReplyTranscriptMirror &&
              meta?.precedingInputAnswer !== true &&
              (targetAssistantMessageIndex === undefined ||
                meta?.assistantMessageIndex === undefined ||
                meta.assistantMessageIndex === targetAssistantMessageIndex)
            );
          });
      const targetCommittedMessageIds = new Set(
        targetOwnedEntries
          .map(
            (entry) =>
              getReplyPayloadMetadata(entry.payload)?.assistantTranscriptSource?.committedMessageId,
          )
          .filter((id): id is string => Boolean(id)),
      );
      const expectedTargetMessageId =
        targetCommittedMessageIds.size === 1 ? [...targetCommittedMessageIds][0] : undefined;
      const targetResponsePrefix = targetOwnedEntries
        .map((entry) => getReplyPayloadMetadata(entry.payload)?.responsePrefix)
        .find((prefix): prefix is string => Boolean(prefix));
      const targetResponseUsageLine = targetOwnedEntries
        .map((entry) => getReplyPayloadMetadata(entry.payload)?.responseUsageLine)
        .findLast((usageLine): usageLine is string => Boolean(usageLine));
      const {
        persistedAssistantContent: content,
        mediaBySource,
        preservedDeliveryCaptions,
        deliveryCaptionEdited,
        deliveryCaptionEdit,
      } = await prepareWebchatReplyMediaForDisplay({
        scope: prepared,
        storePath: scope.storePath,
        inputs: uncommitted.map((entry) => ({ kind: "prepared", plan: entry })),
        abortSignal: params.abortSignal,
        logGateway: params.logGateway,
        includeSensitiveMedia: false,
        includeSensitiveDisplay: false,
        targetAssistantMessageIndex,
        preservePrecedingInputAnswers: true,
        preserveAllDeliveryCaptions: terminalPayloadOutsideMediaPlan,
      });
      if (!content || !hasAssistantDisplayMediaContent(content)) {
        throw new Error("WebChat final media could not be prepared");
      }
      let retained = false;
      try {
        const rewritten = await withSessionTranscriptWriteAssertion(
          scope,
          prepared.assertCurrent,
          () =>
            enrichAssistantTranscriptMediaForRun({
              scope,
              readSource: prepared.readSource,
              runId,
              expectedLifecycleRevision: reply.lifecycleRevision ?? null,
              expectedTargetMessageId,
              content,
              mediaBySource,
              preservedDeliveryCaptions,
              deliveryCaptionEdited,
              deliveryCaptionEdit,
              responsePrefix: targetResponsePrefix,
              responseUsageLine: targetResponseUsageLine,
              mediaUrls: uncommitted.flatMap((entry) => entry.parts.mediaUrls),
            }),
        );
        if (!rewritten) {
          throw new Error("WebChat final media has no owning assistant transcript message");
        }
        retained = true;
        if (
          content.some(
            (block) =>
              block.type === "image" ||
              block.type === "audio" ||
              block.type === "video" ||
              block.type === "attachment",
          ) &&
          !(await attachManagedOutgoingMediaToMessage({
            messageId: rewritten.messageId,
            blocks: content,
          }))
        ) {
          throw new Error("WebChat final media ownership could not be persisted");
        }
        await publishAssistantTranscriptRewrite({
          scope,
          readSource: prepared.readSource,
          rewritten: [rewritten],
        });
      } catch (error) {
        retained ||= hasSqliteWorkerOutcomeUnknown(error);
        throw error;
      } finally {
        if (!retained) {
          await removeManagedOutgoingMediaBlocks({ blocks: content, messageId: null });
        }
      }
    })();
    await work;
  } finally {
    release();
  }
}
