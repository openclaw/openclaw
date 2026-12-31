import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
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
  /** Model state carried into, and left by, the projected messages. */
  seed?: { model?: string; fallback?: string };
  end?: { model?: string; fallback?: string };
};

export function isHiddenChatCommentary(
  props: { persistCommentary?: boolean },
  message: unknown,
  activeCommentaryRunId?: string,
): boolean {
  return (
    props.persistCommentary === false &&
    isKeyedAssistantStreamFallbackMessage(message) &&
    (activeCommentaryRunId === undefined || transcriptRunId(message) !== activeCommentaryRunId)
  );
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
