import { prepareHistoryStream as prepareLiveHistoryStream } from "./chat-history-live-stream.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { reconcileNativeToolPreambles } from "./chat-history-tool-reconciliation.ts";
import { loadChatLiveTools } from "./chat-live-tools.ts";
import { isChatRunStartupPhase, reconcileChatRunStartup } from "./chat-run-startup.ts";
import { buildToolStreamIdentity } from "./tool-stream-identity.ts";
import { bindTextBeforeRootTool } from "./tool-stream-preamble.ts";
import { acceptsToolStreamSession } from "./tool-stream-status.ts";

export async function prepareHistoryStream(
  run: NonNullable<ChatHistoryResult["inFlightRun"]>,
  messages: ChatHistoryResult["messages"],
) {
  const events = run.events?.filter((event) => event.runId === run.runId);
  const tools = events?.length ? await loadChatLiveTools() : undefined;
  return prepareLiveHistoryStream(
    run,
    messages,
    (state, runId, markObservedActivity, usesSnapshotText) => {
      const startup = run.events?.findLast(
        (event) => event.runId === runId && event.stream === "run_status",
      );
      const phase = startup?.data.phase;
      const replayFallback = events?.some(
        (event) => event.stream === "lifecycle" && event.data.phase === "fallback",
      );
      if (
        !replayFallback &&
        (phase === "waiting_for_model" || !markObservedActivity(Boolean(startup)))
      ) {
        if (startup && isChatRunStartupPhase(phase)) {
          reconcileChatRunStartup(state, {
            state: "status",
            runId,
            phase,
            ...(phase === "waiting_for_model"
              ? {
                  waitReason:
                    startup.data.reason === "slot" ? ("slot" as const) : ("response" as const),
                }
              : startup.data.reason === "device"
                ? { waitReason: "device" as const }
                : {}),
            seq: startup.seq,
          });
        }
      }
      if (state.chatRunId !== run.runId) {
        return;
      }
      let starts: Set<string> | undefined;
      for (const event of events ?? []) {
        tools?.handleAgentEvent(state, event, "history");
        const { stream, data } = event;
        if (
          stream === "tool" &&
          data.phase === "start" &&
          !data.parentToolCallId &&
          typeof data.toolCallId === "string" &&
          acceptsToolStreamSession(state, event)
        ) {
          (starts ??= new Set()).add(data.toolCallId);
          if (usesSnapshotText && typeof data.bufferEnd === "number") {
            const entry = state.toolStreamById.get(buildToolStreamIdentity(runId, data.toolCallId));
            if (entry && !entry.parentToolCallId) {
              entry.textLengthBeforeTool = data.bufferEnd;
              bindTextBeforeRootTool(state, entry, data.bufferEnd);
            }
          }
        }
      }
      if (starts && state.toolStreamSyncTimer != null) {
        tools?.flushToolStreamSync(state);
      }
      if (starts || !events) {
        reconcileNativeToolPreambles(state, run.runId, starts);
      }
    },
  );
}
