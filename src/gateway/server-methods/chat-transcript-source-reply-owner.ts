import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import {
  readTranscriptEventId,
  readTranscriptEventMessage,
} from "../../config/sessions/session-accessor.sqlite-read.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { prepareSessionTranscriptHydration } from "../../config/sessions/session-transcript-hydration.js";
import { findTranscriptEvent } from "../../config/sessions/session-transcript-match.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { collectReplyMediaEntries } from "../../infra/outbound/reply-media-entries.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  readAssistantDisplayContent,
} from "../../shared/assistant-display-content.js";
import { readAssistantTextBlocksForPhase } from "../../shared/chat-message-content.js";
import type { AssistantDisplayContentBlock } from "./chat-assistant-content.js";
import type { ResolvedAssistantTranscriptScope } from "./chat-transcript-persistence.js";

export async function readCommittedSourceReplyContent(params: {
  scope: ResolvedAssistantTranscriptScope;
  payload: ReplyPayload;
  abortSignal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<AssistantDisplayContentBlock[] | undefined> {
  const mirror = getReplyPayloadMetadata(params.payload)?.sourceReplyTranscriptMirror;
  if (!mirror?.transcriptOwner || !mirror.idempotencyKey) {
    return undefined;
  }
  const found = await findTranscriptEvent(
    params.scope,
    { kind: "idempotency", key: mirror.idempotencyKey, deliveryMirror: true },
    undefined,
    "committed-source-reply",
  );
  params.assertCurrent();
  const messageId = found && readTranscriptEventId(found.event);
  if (!messageId) {
    return undefined;
  }
  const { anchors } = await readSessionTranscriptAnchorsAsync(
    params.scope,
    { entryIds: [messageId] },
    params.abortSignal,
  );
  params.assertCurrent();
  const content = readAssistantDisplayContent(readTranscriptEventMessage(found.event));
  return anchors.length > 0 && content.length > 0 ? content : undefined;
}

export async function readCommittedCliReplyMediaOwners(params: {
  scope: SessionTranscriptRuntimeTarget;
  payloads: readonly ReplyPayload[];
  runId: string;
  abortSignal?: AbortSignal;
  assertCurrent: () => void;
}) {
  type Source = CommittedCliReplyMediaSource;
  const result = new Map<ReplyPayload, { replies: Source[]; primary?: Source }>();
  const selections = params.payloads.flatMap((payload) => {
    const metadata = getReplyPayloadMetadata(payload);
    const source = metadata?.assistantTranscriptSource;
    if (
      !metadata?.assistantTranscriptOwned ||
      !source ||
      (!metadata.assistantTranscriptIdempotencyKey && !source.committedMessageIds?.length)
    ) {
      return [];
    }
    const ids = [
      ...new Set([
        ...(source.committedMessageIds ?? []),
        ...(source.committedMessageId ? [source.committedMessageId] : []),
      ]),
    ];
    return ids.length ? [{ payload, ids, primary: source.committedMessageId }] : [];
  });
  if (!selections.length) {
    return result;
  }
  const reader = prepareSessionTranscriptHydration(params.scope, undefined, params.abortSignal);
  const { version } = await reader.readMaintenance({ operation: "version" });
  params.assertCurrent();
  if (!version) {
    throw new Error("CLI final media transcript version is unavailable");
  }
  const replies = new Map<string, Source>();
  for (const entryId of new Set(selections.flatMap(({ ids }) => ids))) {
    const { anchor, event } = await reader.readCurrentTurnEntry({
      entryId,
      version,
      includeEntry: true,
      allowLaterAppends: true,
    });
    params.assertCurrent();
    const message = readTranscriptEventMessage(event);
    if (
      anchor &&
      message?.role === "assistant" &&
      message.api === "cli" &&
      readSessionTranscriptRunId(message) === params.runId
    ) {
      replies.set(entryId, { anchor, message });
    }
  }
  for (const selected of selections) {
    const owned = selected.ids.flatMap((id) => replies.get(id) ?? []);
    if (owned.length) {
      result.set(selected.payload, {
        replies: owned,
        primary: selected.primary ? replies.get(selected.primary) : undefined,
      });
    }
  }
  return result;
}

export type CommittedCliReplyMediaSource = {
  anchor: TranscriptEntryAnchor;
  message: Record<string, unknown>;
};

export type AssistantTranscriptMediaGroup = {
  plan: OutboundPayloadPlan[];
  source?: CommittedCliReplyMediaSource;
  payloads: Set<ReplyPayload>;
  responseUsageLine?: string;
};

export function planAssistantTranscriptMedia(params: {
  plan: readonly OutboundPayloadPlan[];
  owners?: Awaited<ReturnType<typeof readCommittedCliReplyMediaOwners>>;
  originalPayloads?: readonly ReplyPayload[];
}) {
  const cliGroups = new Map<
    string,
    AssistantTranscriptMediaGroup & {
      source: CommittedCliReplyMediaSource;
      nativeMediaKeys: Set<string>;
      mediaKeys: Set<string>;
    }
  >();
  const uncommitted: AssistantTranscriptMediaGroup = { plan: [], payloads: new Set() };
  for (const entry of params.plan) {
    const owners = params.owners?.get(entry.payload);
    if (!owners) {
      uncommitted.plan.push(entry);
      uncommitted.payloads.add(entry.payload);
      continue;
    }
    const media = collectReplyMediaEntries(entry.payload, entry.parts.mediaUrls).map((item) =>
      Object.assign(item, {
        keys: [item.url, ...(item.sourceUrls ?? [])]
          .map(normalizeMediaReferenceForComparison)
          .filter(Boolean),
      }),
    );
    const metadata = getReplyPayloadMetadata(entry.payload);
    const explicitUrls = new Set(
      (
        metadata?.assistantTranscriptStructuredMediaUrls ??
        collectReplyMediaEntries(params.originalPayloads?.[entry.sourceIndex] ?? {}).flatMap(
          (item) => [item.url, ...(item.sourceUrls ?? [])],
        )
      )
        .map(normalizeMediaReferenceForComparison)
        .filter(Boolean),
    );
    const addPlan = (target: AssistantTranscriptMediaGroup, selected: typeof media) => {
      target.payloads.add(entry.payload);
      if (selected.length) {
        target.plan.push(
          ...createStructuredOutboundPayloadPlan([
            copyReplyPayloadMetadata(entry.payload, {
              ...entry.payload,
              text: undefined,
              mediaUrl: undefined,
              mediaUrls: selected.map(({ url }) => url),
              attachments: entry.payload.attachments
                ? selected.map(({ attachment }) => attachment ?? {})
                : undefined,
            }),
          ]),
        );
      }
    };
    for (const source of owners.replies) {
      const { anchor, message } = source;
      let group = cliGroups.get(anchor.entryId);
      if (!group) {
        const authored = new Set(
          filterStringEntries(asOptionalRecord(message.openclawDelivery)?.mediaUrls),
        );
        const finalBlocks = readAssistantTextBlocksForPhase(message, "final_answer");
        const blocks =
          message.display === false
            ? []
            : finalBlocks.length
              ? finalBlocks
              : readAssistantTextBlocksForPhase(message);
        const finalUrls = new Set(
          blocks.flatMap(({ text }) =>
            (splitMediaFromOutput(text).mediaUrls ?? [])
              .filter((url) => authored.has(url))
              .map(normalizeMediaReferenceForComparison),
          ),
        );
        const decorated = Array.isArray(message[ASSISTANT_DISPLAY_CONTENT_FIELD]);
        group = {
          source,
          nativeMediaKeys: decorated ? new Set() : finalUrls,
          mediaKeys: decorated ? finalUrls : new Set(),
          plan: [],
          payloads: new Set(),
        };
        cliGroups.set(anchor.entryId, group);
      }
      const target = group;
      const primary = owners.primary?.anchor.entryId === anchor.entryId;
      if (primary) {
        target.responseUsageLine = metadata?.responseUsageLine;
      }
      addPlan(
        target,
        media.filter(({ keys }) => {
          if (
            keys.some((key) => target.mediaKeys.has(key)) ||
            (!keys.some((key) => target.nativeMediaKeys.has(key)) &&
              !(primary && keys.some((key) => explicitUrls.has(key))))
          ) {
            return false;
          }
          keys.forEach((key) => target.mediaKeys.add(key));
          return true;
        }),
      );
    }
    if (!owners.primary) {
      addPlan(
        uncommitted,
        media.filter(({ keys }) => keys.some((key) => explicitUrls.has(key))),
      );
    }
  }
  const groups: AssistantTranscriptMediaGroup[] = [...cliGroups.values()];
  if (uncommitted.plan.some(({ parts }) => parts.mediaUrls.length > 0)) {
    groups.push(uncommitted);
  }
  return groups;
}
