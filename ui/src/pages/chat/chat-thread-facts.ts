import {
  asNullableRecord as asRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { composeTranscriptDisplay } from "../../../../src/chat/transcript-display-position.js";
import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { isAssistantHeartbeatAckForDisplay } from "../../lib/chat/heartbeat-display.ts";
import type { ReplyAttributionFacts } from "./chat-thread-grouping.ts";
import {
  isKeyedAssistantStreamFallbackMessage,
  transcriptRunId,
} from "./chat-thread-run-identity.ts";
import { knownStreamCausalInterval } from "./stream-causal-boundary.ts";
import { extractToolMessageRefs } from "./tool-stream-identity.ts";

export type ChatItemsFacts = ReplyAttributionFacts & {
  hasContentBeforeProgress?: boolean;
  streamOnset?: Extract<ChatItem, { kind: "stream" }>;
  history?: unknown[];
  completionIds?: ReadonlySet<string>;
  firsts: Map<string, unknown>;
  indexedDividers: unknown[];
  probe?: unknown;
  modelBefore?: string;
  fallbackBefore?: string;
};

export function isHiddenChatCommentary(
  props: { persistCommentary?: boolean; showLiveText?: boolean },
  message: unknown,
  activeCommentaryRunId?: string,
  hideLiveText = false,
): boolean {
  // History catch-up saves text from before a tool call without an item identity.
  const savedSegment =
    props.showLiveText === false &&
    asRecord(asRecord(message)?.openclawStreamFallback)?.source === "segment";
  if (!savedSegment && !isKeyedAssistantStreamFallbackMessage(message)) {
    return false;
  }
  return activeCommentaryRunId !== undefined && transcriptRunId(message) === activeCommentaryRunId
    ? hideLiveText
    : props.persistCommentary === false;
}

/**
 * Text may still precede more work even in the "answer" phase, so a reader who
 * turns live text off sees only activity until the run settles.
 */
export function hidesLiveReplyText(props: {
  showLiveText?: boolean;
  runActive?: boolean;
  runWorking?: boolean;
}): boolean {
  return props.showLiveText === false && Boolean(props.runActive || props.runWorking);
}

const withoutText = new WeakMap<object, Record<string, unknown>>();

function withoutMessageText(record: Record<string, unknown>): Record<string, unknown> {
  let hidden = withoutText.get(record);
  if (!hidden) {
    const content = Array.isArray(record.content)
      ? record.content.filter((block) => asRecord(block)?.type !== "text")
      : [];
    hidden = { ...record, content };
    withoutText.set(record, hidden);
  }
  return hidden;
}

/**
 * Saved text that more work in the run follows is a note, whether the provider
 * saves it beside the call or in its own row. Nothing follows the answer, so it
 * stays even while the session row still reports the run. Imported rows carry no
 * run identity; the run's known interval bounds them.
 */
export function withoutLiveRunNotes(messages: unknown[], runId: string): unknown[] {
  const interval = knownStreamCausalInterval(messages, runId);
  let workFollows = false;
  return messages
    .toReversed()
    .map((message, reversedIndex) => {
      const index = messages.length - 1 - reversedIndex;
      const owner = transcriptRunId(message);
      const inRun =
        owner === runId ||
        (owner === undefined &&
          interval !== null &&
          index >= interval.start &&
          index < interval.end);
      const record = asRecord(message);
      if (!inRun || record?.role !== "assistant") {
        return message;
      }
      const note = workFollows || record.stopReason === "toolUse";
      workFollows ||= extractToolMessageRefs(message).length > 0;
      return note ? withoutMessageText(record) : message;
    })
    .toReversed();
}

export function displayChatHistory(props: {
  messages: unknown[];
  persistCommentary?: boolean;
}): unknown[] {
  return composeTranscriptDisplay(
    props.messages.filter(
      (message) =>
        asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.silentTurnActivity !== true &&
        !isAssistantHeartbeatAckForDisplay(message),
    ),
  );
}
