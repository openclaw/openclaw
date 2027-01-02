import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { getRuntimeConfig } from "../../config/io.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { rewritePreparedAssistantTranscriptMessageForRun } from "../../config/sessions/session-message-rewrite.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import {
  attachManagedOutgoingMediaToMessage,
  buildManagedMediaFailureBlock,
  findUnownedManagedOutgoingMediaBlocks,
  removeManagedOutgoingMediaBlocks,
} from "../managed-image-attachments.js";
import {
  type AssistantDisplayContentBlock,
  hasAssistantDisplayMediaContent,
} from "../server-methods/chat-assistant-content.js";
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

export type AgentRunFinalMediaDelivery = "complete" | "partial";

export async function finalizeAgentRunMedia(
  params: Omit<
    Parameters<typeof createAssistantCommentaryMediaCustody>[0],
    "logGateway" | "prepareAssistantTranscriptMessage"
  > & {
    logGateway: Parameters<typeof prepareWebchatReplyMediaForDisplay>[0]["logGateway"];
    options: Parameters<typeof selectSourceDeliverablePayloads>[1];
    assertSettlementCurrent?: () => void;
  },
  reply: NonNullable<
    Parameters<NonNullable<AgentCommandGatewayIngressOpts["beforeTerminalDelivery"]>>[0]
  >,
  candidates: OutboundPayloadPlan[],
  reportDelivery?: (delivery: AgentRunFinalMediaDelivery) => void,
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
        const assertTargetCurrent = () => {
          try {
            assertExistingDatabaseIdentity(source.path, databaseIdentity, source.databaseBirthtime);
          } catch {
            throw new SessionTranscriptWriterClaimReboundError();
          }
          if (
            !active ||
            !predicate?.isCurrent() ||
            !authority.matches(scope.sessionEntry, placement.current(), getRuntimeConfig())
          ) {
            throw new SessionTranscriptWriterClaimReboundError();
          }
        };
        return {
          ...scope,
          readSource: source,
          workspace: authority.workspace,
          prepareRead: predicate.prepareRead,
          release,
          assertTargetCurrent,
          assertCurrent: () => {
            assertCurrent();
            assertTargetCurrent();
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
      const committedMedia = committedSourceContent.some(
        (content, index) => answersCurrentInput(plan[index]) && content?.some(isManagedMediaBlock),
      );
      const uncommitted = plan.filter((_, index) => !committedSourceContent[index]);
      if (!uncommitted.some(({ parts }) => parts.mediaUrls.length > 0)) {
        if (committedMedia) {
          reportDelivery?.("complete");
        }
        return;
      }
      const {
        persistedAssistantContent: content,
        mediaBySource,
        mediaByInput,
      } = await prepareWebchatReplyMediaForDisplay({
        scope: prepared,
        storePath: scope.storePath,
        inputs: uncommitted.map((entry) => ({ kind: "prepared", plan: entry })),
        abortSignal: params.abortSignal,
        logGateway: params.logGateway,
        includeSensitiveMedia: false,
        includeSensitiveDisplay: false,
      });
      if (!content || !hasAssistantDisplayMediaContent(content)) {
        throw new Error("WebChat final media could not be prepared");
      }
      const reportCurrentInputDelivery = (withheld?: ReadonlySet<AssistantDisplayContentBlock>) => {
        if (!reportDelivery) {
          return;
        }
        const currentInputMedia = uncommitted.flatMap((entry, index) => {
          if (!answersCurrentInput(entry) || entry.parts.mediaUrls.length === 0) {
            return [];
          }
          const blocks = mediaByInput[index] ?? [];
          const media = blocks.filter((block) => block.type !== "text");
          const delivered = media.filter(
            (block) => isManagedMediaBlock(block) && !withheld?.has(block),
          ).length;
          return [
            {
              delivered,
              complete: delivered === media.length,
            },
          ];
        });
        if (committedMedia || currentInputMedia.some(({ delivered }) => delivered > 0)) {
          reportDelivery(
            currentInputMedia.every(({ complete }) => complete) ? "complete" : "partial",
          );
        }
      };
      const transcriptTarget = {
        scope,
        readSource: prepared.readSource,
        runId,
        expectedLifecycleRevision: reply.lifecycleRevision ?? null,
      };
      let retained = false;
      try {
        const rewritten = await withSessionTranscriptWriteAssertion(
          scope,
          prepared.assertCurrent,
          () =>
            enrichAssistantTranscriptMediaForRun({
              ...transcriptTarget,
              content,
              mediaBySource,
              mediaUrls: uncommitted.flatMap((entry) => entry.parts.mediaUrls),
            }),
        );
        if (!rewritten) {
          throw new Error("WebChat final media has no owning assistant transcript message");
        }
        retained = true;
        if (content.some(isManagedMediaBlock)) {
          let ownershipFailure: { error: unknown } | undefined;
          try {
            if (
              !(await attachManagedOutgoingMediaToMessage({
                assertCurrent: params.assertSettlementCurrent,
                messageId: rewritten.messageId,
                blocks: content,
              }))
            ) {
              ownershipFailure = {
                error: new Error("WebChat final media ownership could not be persisted"),
              };
            }
          } catch (error) {
            if (hasSqliteWorkerOutcomeUnknown(error)) {
              throw error;
            }
            if (error !== undefined) {
              ownershipFailure = { error };
            }
          }
          if (ownershipFailure) {
            const { error: ownershipError } = ownershipFailure;
            try {
              const unowned = await findUnownedManagedOutgoingMediaBlocks({
                messageId: rewritten.messageId,
                blocks: content,
              });
              const failures = new Map<string, AssistantDisplayContentBlock>();
              for (const block of unowned) {
                const failure = toOwnershipFailureBlock(block);
                for (const url of readMediaBlockUrls(block)) {
                  failures.set(url, failure);
                }
              }
              const withdrawn = await withSessionTranscriptWriteAssertion(
                scope,
                params.assertSettlementCurrent
                  ? prepared.assertTargetCurrent
                  : prepared.assertCurrent,
                () =>
                  rewritePreparedAssistantTranscriptMessageForRun({
                    ...transcriptTarget,
                    rewriteMessage: (message) => {
                      const display = message[ASSISTANT_DISPLAY_CONTENT_FIELD];
                      return Array.isArray(display)
                        ? {
                            ...message,
                            [ASSISTANT_DISPLAY_CONTENT_FIELD]: display.map((block) => {
                              const record = asOptionalRecord(block);
                              const failure =
                                record && isManagedMediaBlock(record)
                                  ? readMediaBlockUrls(record)
                                      .map((url) => failures.get(url))
                                      .find((entry) => entry !== undefined)
                                  : undefined;
                              return failure ?? block;
                            }),
                          }
                        : message;
                    },
                  }),
              );
              if (withdrawn) {
                retained = false;
                await publishAssistantTranscriptRewrite({
                  scope,
                  readSource: prepared.readSource,
                  rewritten: [withdrawn],
                  assertCurrent: params.assertSettlementCurrent,
                });
                reportCurrentInputDelivery(unowned);
              }
            } catch (withdrawError) {
              throw createSqliteLifecycleAggregateError(
                [ownershipError, withdrawError],
                "WebChat final media ownership failed and its chat block could not be withdrawn",
                ownershipError,
              );
            }
            throw ownershipError;
          }
        }
        await publishAssistantTranscriptRewrite({
          scope,
          readSource: prepared.readSource,
          rewritten: [rewritten],
          assertCurrent: params.assertSettlementCurrent,
        });
        reportCurrentInputDelivery();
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

function answersCurrentInput(entry: OutboundPayloadPlan | undefined): boolean {
  return (
    entry !== undefined && getReplyPayloadMetadata(entry.payload)?.precedingInputAnswer !== true
  );
}

function isManagedMediaBlock(block: AssistantDisplayContentBlock): boolean {
  return (
    block.type === "image" ||
    block.type === "audio" ||
    block.type === "video" ||
    block.type === "attachment"
  );
}

function readMediaBlockUrls(block: Record<string, unknown>): string[] {
  const attachment = block.type === "attachment" ? asOptionalRecord(block.attachment) : undefined;
  return [block.url, block.openUrl, attachment?.url].filter(
    (url): url is string => typeof url === "string" && url !== "",
  );
}

function toOwnershipFailureBlock(
  block: AssistantDisplayContentBlock,
): AssistantDisplayContentBlock {
  const type = block.type;
  if (type !== "image" && type !== "audio" && type !== "video" && type !== "attachment") {
    return block;
  }
  const media = (type === "attachment" ? asOptionalRecord(block.attachment) : undefined) ?? block;
  const label = [media.label, media.alt, media.title].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  return buildManagedMediaFailureBlock({
    code: "delivery-failed",
    kind: type === "attachment" ? "document" : type,
    label: label ?? type,
    ...(typeof media.mimeType === "string" ? { mimeType: media.mimeType } : {}),
  });
}
