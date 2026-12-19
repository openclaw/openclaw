import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import {
  readTranscriptEventId,
  readTranscriptEventMessage,
} from "../../config/sessions/session-accessor.sqlite-read.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { prepareSessionTranscriptHydration } from "../../config/sessions/session-transcript-hydration.js";
import { findTranscriptEvent } from "../../config/sessions/session-transcript-match.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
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
  type Source = { anchor: TranscriptEntryAnchor; message: Record<string, unknown> };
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
