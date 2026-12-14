import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { composeTranscriptDisplay } from "../../../../src/chat/transcript-display-position.js";
import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { isAssistantHeartbeatAckForDisplay } from "../../lib/chat/heartbeat-display.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { pendingInputSetupStatus } from "./chat-pending-input-display.ts";
import type { ReplyAttributionFacts } from "./chat-thread-grouping.ts";
import type { ChatInputPlacementProps } from "./chat-thread-inputs.ts";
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

export function displayChatHistory(
  props: ChatInputPlacementProps & {
    messages: unknown[];
    persistCommentary?: boolean;
  },
): unknown[] {
  return composeTranscriptDisplay(
    props.messages.filter((message) => {
      const metadata = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
      if (metadata?.silentTurnActivity === true || isAssistantHeartbeatAckForDisplay(message)) {
        return false;
      }
      if (metadata?.kind !== "pending-send" || !metadata.state || !props.pendingInputs?.length) {
        return true;
      }
      const runId = readChatThreadMessageIdentity(message)?.sendId;
      return !props.pendingInputs.some(
        (input) =>
          input.runId &&
          input.runId === runId &&
          (input.steerNow || pendingInputSetupStatus(input, props)),
      );
    }),
  );
}
