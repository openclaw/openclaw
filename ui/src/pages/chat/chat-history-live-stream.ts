import type { SessionProjectionRun } from "@openclaw/gateway-client/browser";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isHiddenAssistantStreamText } from "../../lib/chat/message-visibility.ts";
import { positiveRunStart } from "../../lib/session-run-state.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { isChatRunRecoveryStatus, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";
import { replaceChatStream } from "./stream-causal-boundary.ts";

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
    fallbackStartedAt?: number | null,
  ) => {
    const snapshotStartedAt = positiveRunStart(run.startedAt);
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
    if (snapshotStartedAt != null) {
      state.chatSnapshotStart = {
        sessionKey: state.sessionKey,
        runId: inFlightRunId,
        startedAt: snapshotStartedAt,
      };
    }
    state.chatStreamStartedAt =
      snapshotStartedAt ?? fallbackStartedAt ?? state.chatStreamStartedAt ?? Date.now();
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

export function retainPersistedStreamPrefix(
  host: Pick<
    ChatHistoryHost,
    "chatRunId" | "chatStream" | "chatStreamStartedAt" | "chatStreamSegments"
  >,
  text = host.chatStream,
): void {
  if (text?.trim() && host.chatRunId) {
    host.chatStreamSegments = [
      ...(host.chatStreamSegments ?? []),
      {
        text,
        ts: host.chatStreamStartedAt ?? Date.now(),
        runId: host.chatRunId,
        persisted: true,
      },
    ];
  }
  if (text === host.chatStream) {
    host.chatStream = null;
    host.chatStreamStartedAt = null;
  }
}
