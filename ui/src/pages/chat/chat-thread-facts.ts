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
  props: { persistCommentary?: boolean },
  message: unknown,
  activeCommentaryRunId?: string,
  hideLiveText = false,
): boolean {
  if (!isKeyedAssistantStreamFallbackMessage(message)) {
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

/** Some providers save text in the same message as the tool call it precedes. */
export function withoutToolCallText(message: unknown): unknown {
  const record = asRecord(message);
  if (
    record?.role !== "assistant" ||
    record.stopReason !== "toolUse" ||
    !Array.isArray(record.content)
  ) {
    return message;
  }
  let hidden = withoutText.get(record);
  if (!hidden) {
    const content = record.content.filter((block) => asRecord(block)?.type !== "text");
    hidden = { ...record, content };
    withoutText.set(record, hidden);
  }
  return hidden;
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
