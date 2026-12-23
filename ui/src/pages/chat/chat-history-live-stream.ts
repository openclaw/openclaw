import type { SessionProjectionRun } from "@openclaw/gateway-client/browser";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isHiddenAssistantStreamText } from "../../lib/chat/message-visibility.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { isChatRunRecoveryStatus, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";
import { replaceChatStream, retainPersistedStreamPrefix } from "./stream-causal-boundary.ts";

export function prepareHistoryStream(
  run: NonNullable<ChatHistoryResult["inFlightRun"]>,
  messages: ChatHistoryResult["messages"],
  replayProgress?: (
    state: ChatHistoryHost,
    runId: string,
    markObservedActivity: (hasStartup: boolean) => boolean,
    usesSnapshotText: boolean,
  ) => void,
) {
  return (
    state: ChatHistoryHost,
    inFlightRunId: string,
    live: SessionProjectionRun | undefined,
    preferSnapshot: boolean,
    observedRunActivity?: boolean,
  ) => {
    const source = run.textFromMessage;
    const persisted = Array.isArray(source)
      ? source.map((index) => extractText(messages?.[index])).join("\n\n")
      : source != null && extractText(messages?.[source]);
    const bufferedText = (persisted || "") + (run.text ?? "");
    const liveSeq = live?.eventSeq;
    const usesSnapshotText =
      preferSnapshot ||
      (liveSeq !== undefined &&
        run.textThroughEventSeq !== undefined &&
        liveSeq <= run.textThroughEventSeq);
    const text = usesSnapshotText ? bufferedText : extractText(live?.message);
    const visible = text && !isHiddenAssistantStreamText(text) ? text : null;
    if (usesSnapshotText) {
      replaceChatStream(state, visible);
      if (persisted) {
        retainPersistedStreamPrefix(state, persisted);
      }
    } else {
      state.chatStream = visible;
    }
    const start = asPositiveFiniteNumber(run.startedAt);
    if (start !== undefined) {
      state.chatStreamStartedAt = Math.min(start, Date.now());
    }
    const markObservedActivity = (hasStartup: boolean) => {
      if (
        (bufferedText ||
          (!hasStartup &&
            state.chatRunStartup?.runId !== inFlightRunId &&
            (observedRunActivity ?? state.knownAgentRunIds?.has(inFlightRunId)))) &&
        !isChatRunRecoveryStatus(state.chatRunStartup)
      ) {
        reconcileChatRunStartup(state, { state: "activity", runId: inFlightRunId });
        return true;
      }
      return false;
    };
    if (replayProgress) {
      replayProgress(state, inFlightRunId, markObservedActivity, usesSnapshotText);
    } else {
      markObservedActivity(false);
    }
  };
}
