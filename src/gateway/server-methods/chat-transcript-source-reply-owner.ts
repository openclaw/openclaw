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
  entryIds: readonly string[];
  runId: string;
  abortSignal?: AbortSignal;
  assertCurrent: () => void;
}) {
  const keys = new Set(
    params.payloads.flatMap((payload) => {
      const metadata = getReplyPayloadMetadata(payload);
      return metadata?.assistantTranscriptOwned && metadata.assistantTranscriptIdempotencyKey
        ? [metadata.assistantTranscriptIdempotencyKey]
        : [];
    }),
  );
  if (!keys.size || !params.entryIds.length) {
    return undefined;
  }
  const reader = prepareSessionTranscriptHydration(params.scope, undefined, params.abortSignal);
  const { version } = await reader.readMaintenance({ operation: "version" });
  params.assertCurrent();
  if (!version) {
    throw new Error("CLI final media transcript version is unavailable");
  }
  const replies: { anchor: TranscriptEntryAnchor; message: Record<string, unknown> }[] = [];
  const ownedKeys = new Set<string>();
  for (const entryId of params.entryIds) {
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
      replies.push({ anchor, message });
      if (anchor.idempotencyKey && keys.has(anchor.idempotencyKey)) {
        ownedKeys.add(anchor.idempotencyKey);
      }
    }
  }
  return ownedKeys.size ? { keys: ownedKeys, replies } : undefined;
}
