import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { selectSourceDeliverablePayloads } from "../../agents/command/delivery-result.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { copyReplyPayloadMetadata, getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { getRuntimeConfig } from "../../config/io.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import { createOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import { readAssistantTextBlocksForPhase } from "../../shared/chat-message-content.js";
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
import {
  readCommittedCliReplyMediaOwners,
  readCommittedSourceReplyContent,
} from "../server-methods/chat-transcript-source-reply-owner.js";
import { withGatewaySessionEntry } from "../session-utils-store.js";
import {
  capturePlacementReplicaRead,
  prepareSessionPlacementRead,
} from "../worker-environments/placement-turn-authority.js";

export async function finalizeAgentRunMedia(
  params: Parameters<typeof createAssistantCommentaryMediaCustody>[0] & {
    options: AgentCommandGatewayIngressOpts;
    cliReplyIds: readonly string[];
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
      const cli = await readCommittedCliReplyMediaOwners({
        scope: {
          ...scope,
          agentId: prepared.readSource.agentId,
          storePath: prepared.readSource.path,
        },
        payloads: plan.map(({ payload }) => payload),
        entryIds: params.cliReplyIds,
        runId,
        abortSignal: params.abortSignal,
        assertCurrent: prepared.assertCurrent,
      });
      const cliPlan = new Set(
        cli
          ? plan.filter(({ payload }) =>
              cli.keys.has(getReplyPayloadMetadata(payload)?.assistantTranscriptIdempotencyKey ?? ""),
            )
          : [],
      );
      const selectedUrls = new Set(
        [...cliPlan].flatMap(({ parts }) => parts.mediaUrls.map(normalizeMediaReferenceForComparison)),
      );
      const ownedUrls = new Set<string>();
      type MediaGroup = {
        plan: OutboundPayloadPlan[];
        nativeMediaUrls?: string[];
        source?: NonNullable<typeof cli>["replies"][number];
      };
      type CliMediaGroup = MediaGroup & { mediaKeys: Set<string>; nativeMediaUrls: string[] };
      const groups: MediaGroup[] = [];
      const cliGroups = new Map<string, CliMediaGroup>();
      for (const source of cli?.replies ?? []) {
        const { anchor, message } = source;
        const authored = new Set(
          filterStringEntries(asOptionalRecord(message.openclawDelivery)?.mediaUrls),
        );
        authored.forEach((url) => ownedUrls.add(normalizeMediaReferenceForComparison(url)));
        const finalBlocks = readAssistantTextBlocksForPhase(message, "final_answer");
        const blocks =
          message.display === false
            ? []
            : finalBlocks.length
              ? finalBlocks
              : readAssistantTextBlocksForPhase(message);
        const mediaUrls: string[] = [];
        const finalUrls = new Set<string>();
        for (const { text } of blocks) {
          for (const url of splitMediaFromOutput(text).mediaUrls ?? []) {
            if (!authored.has(url)) {
              continue;
            }
            const normalized = normalizeMediaReferenceForComparison(url);
            if (selectedUrls.has(normalized) && !finalUrls.has(normalized)) {
              finalUrls.add(normalized);
              mediaUrls.push(url);
            }
          }
        }
        const group: CliMediaGroup = {
          source,
          mediaKeys: finalUrls,
          nativeMediaUrls: Array.isArray(message[ASSISTANT_DISPLAY_CONTENT_FIELD]) ? [] : mediaUrls,
          plan: [],
        };
        groups.push(group);
        if (anchor.idempotencyKey) {
          cliGroups.set(anchor.idempotencyKey, group);
        }
      }
      const uncommitted: OutboundPayloadPlan[] = [];
      for (const [index, entry] of plan.entries()) {
        if (committedSourceContent[index]) {
          continue;
        }
        const group = cliPlan.has(entry)
          ? cliGroups.get(
              getReplyPayloadMetadata(entry.payload)?.assistantTranscriptIdempotencyKey ?? "",
            )
          : undefined;
        if (!group) {
          uncommitted.push(entry);
          continue;
        }
        const raw = reply.payloads?.[entry.sourceIndex];
        const mediaUrls = group.nativeMediaUrls.splice(0);
        const addMedia = (url: string, explicit: boolean) => {
          const normalized = normalizeMediaReferenceForComparison(url);
          if ((!explicit && ownedUrls.has(normalized)) || group.mediaKeys.has(normalized)) {
            return;
          }
          group.mediaKeys.add(normalized);
          mediaUrls.push(url);
        };
        for (const url of [...(raw?.mediaUrls ?? []), ...(raw?.mediaUrl ? [raw.mediaUrl] : [])]) {
          addMedia(url, true);
        }
        for (const url of entry.parts.mediaUrls) {
          addMedia(url, false);
        }
        if (mediaUrls.length) {
          group.plan.push(
            ...createOutboundPayloadPlan([
              copyReplyPayloadMetadata(entry.payload, {
                ...raw,
                text: undefined,
                mediaUrl: undefined,
                mediaUrls,
              }),
            ]),
          );
        }
      }
      if (uncommitted.some(({ parts }) => parts.mediaUrls.length > 0)) {
        groups.push({ plan: uncommitted });
      }
      for (const group of groups) {
        if (group.nativeMediaUrls?.length) {
          group.plan.push(...createOutboundPayloadPlan([{ mediaUrls: group.nativeMediaUrls }]));
        }
        if (!group.plan.length) {
          continue;
        }
        const { persistedAssistantContent: content, mediaBySource } =
          await prepareWebchatReplyMediaForDisplay({
            scope: prepared,
            storePath: scope.storePath,
            inputs: group.plan.map((entry) => ({ kind: "prepared", plan: entry })),
            abortSignal: params.abortSignal,
            includeSensitiveMedia: false,
            includeSensitiveDisplay: false,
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
                source: group.source,
                expectedLifecycleRevision: reply.lifecycleRevision ?? null,
                content,
                mediaBySource,
                mediaUrls: group.plan.flatMap((entry) => entry.parts.mediaUrls),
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
      }
    })();
    await work;
  } finally {
    release();
  }
}
