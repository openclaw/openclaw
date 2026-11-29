import type { SessionProjectionRun } from "@openclaw/gateway-client/browser";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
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
    text: string,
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
    const snapshotStartedAt = asFiniteNumber(run.startedAt);
    const source = run.textFromMessage;
    const persisted = Array.isArray(source)
      ? source.map((index) => extractText(messages?.[index])).join("\n\n")
      : source != null && extractText(messages?.[source]);
    const bufferedText = (persisted || "") + (run.text ?? "");
    const liveSeq = live?.seq;
    // A delta received during the read wins unless this same run's transcript
    // retirement already covered it. Newer output can be identical prose.
    const usesSnapshotText =
      preferSnapshot ||
      (liveSeq !== undefined &&
        run.retiredThroughSeq !== undefined &&
        liveSeq <= run.retiredThroughSeq);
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
    state.chatStreamStartedAt = snapshotStartedAt ?? state.chatStreamStartedAt ?? Date.now();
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
      replayProgress(state, inFlightRunId, bufferedText, markObservedActivity, usesSnapshotText);
    } else {
      markObservedActivity(false);
    }
  };
}
