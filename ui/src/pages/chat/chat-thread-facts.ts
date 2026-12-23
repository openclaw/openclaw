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

/** Hides silent background activity, except what follows another session's message in its run. */
export function displayChatHistory(props: {
  messages: unknown[];
  persistCommentary?: boolean;
}): unknown[] {
  const sentRunIds = new Set<unknown>();
  return composeTranscriptDisplay(
    props.messages.filter((message) => {
      const sentRunId = readSessionSendInputRunId(message);
      if (sentRunId) {
        sentRunIds.add(sentRunId);
      }
      const meta = readTranscriptMeta(message);
      return (
        (meta?.silentTurnActivity !== true || sentRunIds.has(meta.runId)) &&
        !isAssistantHeartbeatAckForDisplay(message)
      );
    }),
  );
}

/** Finds messages from other sessions that no visible activity follows in their silent run. */
export function unansweredSessionInputs(
  history: readonly unknown[],
  isVisible: (activity: unknown) => boolean,
): ReadonlySet<unknown> {
  const unanswered = new Map<unknown, unknown[]>();
  for (const message of history) {
    const meta = readTranscriptMeta(message);
    if (meta?.silentTurnInput === true) {
      const runId = readSessionSendInputRunId(message);
      unanswered.set(runId, [...(unanswered.get(runId) ?? []), message]);
    } else if (
      meta?.silentTurnActivity === true &&
      unanswered.has(meta.runId) &&
      isVisible(message)
    ) {
      unanswered.delete(meta.runId);
    }
  }
  return new Set([...unanswered.values()].flat());
}
