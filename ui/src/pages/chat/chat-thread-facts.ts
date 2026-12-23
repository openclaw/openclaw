import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { composeTranscriptDisplay } from "../../../../src/chat/transcript-display-position.js";
import { readSessionSendInputRunId } from "../../../../src/shared/session-send-input.js";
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
): boolean {
  return (
    props.persistCommentary === false &&
    isKeyedAssistantStreamFallbackMessage(message) &&
    (activeCommentaryRunId === undefined || transcriptRunId(message) !== activeCommentaryRunId)
  );
}

const readTranscriptMeta = (message: unknown) =>
  asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);

/** Hides the activity of silent background turns, except turns another session's message started. */
export function displayChatHistory(props: {
  messages: unknown[];
  persistCommentary?: boolean;
}): unknown[] {
  let sentRunIds: Set<string | undefined> | undefined;
  const answersSession = (runId: unknown) => {
    sentRunIds ??= new Set(props.messages.map(readSessionSendInputRunId));
    return typeof runId === "string" && sentRunIds.has(runId);
  };
  return composeTranscriptDisplay(
    props.messages.filter((message) => {
      const meta = readTranscriptMeta(message);
      return (
        (meta?.silentTurnActivity !== true || answersSession(meta.runId)) &&
        !isAssistantHeartbeatAckForDisplay(message)
      );
    }),
  );
}

/** Finds messages from other sessions whose turn ended without any text or tool activity. */
export function unansweredSessionInputs(history: readonly unknown[]): ReadonlySet<unknown> {
  const inputs = history.filter((message) => readTranscriptMeta(message)?.silentTurnInput === true);
  if (inputs.length === 0) {
    return new Set();
  }
  const activeRunIds = new Set(history.map((message) => readTranscriptMeta(message)?.runId));
  return new Set(inputs.filter((message) => !activeRunIds.has(readSessionSendInputRunId(message))));
}
