import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { extractText } from "../../lib/chat/message-extract.ts";
import { prepareHistoryStream as prepareLiveHistoryStream } from "./chat-history-live-stream.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatLiveTools } from "./chat-live-tools.ts";
import { isChatRunStartupPhase, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { knownStreamCausalInterval } from "./stream-causal-boundary.ts";
import { buildToolStreamIdentity, extractToolMessageRefs } from "./tool-stream-identity.ts";
import { bindTextBeforeRootTool } from "./tool-stream-preamble.ts";
import { acceptsToolStreamSession } from "./tool-stream-status.ts";

function reconcileNativeToolPreambles(
  state: ChatState,
  runId: string,
  snapshot: string,
  starts: ReadonlyMap<string, number> | undefined,
) {
  const segments = state.chatStreamSegments;
  if (!snapshot && !segments.length) {
    return;
  }
  const messages = state.chatMessages;
  const interval = knownStreamCausalInterval(messages, runId);
  if (!interval && !starts?.size) {
    return;
  }
  const imported = new Map<string, string>();
  const preceding: string[] = [];
  let covered = 0;
  for (const message of interval ? messages.slice(interval.start, interval.end) : messages) {
    const identity = readSessionMessageIdentity(message);
    if (!interval && identity?.role === "user") {
      break;
    }
    if (
      asOptionalRecord(message)?.provider !== "claude-cli" ||
      !identity?.isImported ||
      identity.role !== "assistant" ||
      (identity.runId && identity.runId !== runId)
    ) {
      preceding.length = 0;
      continue;
    }
    const text = extractText(message)?.trim();
    if (text) {
      preceding.push(text);
    }
    const [call] = extractToolMessageRefs(message);
    if (!call) {
      continue;
    }
    const end = starts?.get(call.id);
    if (preceding.length && (!starts || end !== undefined)) {
      const preamble = preceding.join("\n\n");
      imported.set(call.id, preamble);
      if (
        end &&
        end > covered &&
        end <= snapshot.length &&
        snapshot.slice(covered, end).trim() === preamble
      ) {
        covered = end;
      }
    }
    preceding.length = 0;
  }
  if (!imported.size) {
    return;
  }
  const prefix = snapshot.slice(0, covered);
  const durable = state.chatStream?.startsWith(prefix) ? prefix : "";
  const retained = segments.filter(({ runId: owner, toolCallId, itemId, text }) => {
    const native = toolCallId && imported.get(toolCallId);
    if (owner !== runId || !native) {
      return true;
    }
    return itemId
      ? native !== text.trim() || !imported.delete(toolCallId)
      : !durable || !durable.startsWith(text);
  });
  if (
    durable &&
    !retained.some((part) => part.persisted && part.runId === runId && part.text === durable)
  ) {
    retained.push({
      runId,
      text: durable,
      ts: state.chatStreamStartedAt ?? Date.now(),
      persisted: true,
    });
  } else if (retained.length === segments.length) {
    return;
  }
  state.chatStreamSegments = retained;
}

export async function prepareHistoryStream(
  run: NonNullable<ChatHistoryResult["inFlightRun"]>,
  messages: ChatHistoryResult["messages"],
) {
  const events = run.events?.filter((event) => event.runId === run.runId);
  const tools = events?.length ? await loadChatLiveTools() : undefined;
  return prepareLiveHistoryStream(
    run,
    messages,
    (state, runId, text, markObservedActivity, usesSnapshotText) => {
      const startup = run.events?.findLast(
        (event) => event.runId === runId && event.stream === "run_status",
      );
      const phase = startup?.data.phase;
      const replayFallback = events?.some(
        (event) => event.stream === "lifecycle" && event.data.phase === "fallback",
      );
      if (
        !replayFallback &&
        (phase === "waiting_for_model" ||
          phase === "waiting_for_command" ||
          !markObservedActivity(Boolean(startup)))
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
              : {}),
            seq: startup.seq,
          });
        }
      }
      if (state.chatRunId !== run.runId) {
        return;
      }
      let starts: Map<string, number> | undefined;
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
          (starts ??= new Map()).set(
            data.toolCallId,
            typeof data.bufferEnd === "number" ? data.bufferEnd : 0,
          );
          if (usesSnapshotText && typeof data.bufferEnd === "number") {
            const entry = state.toolStreamById.get(buildToolStreamIdentity(runId, data.toolCallId));
            if (entry && !entry.parentToolCallId) {
              bindTextBeforeRootTool(state, entry, data.bufferEnd);
            }
          }
        }
      }
      if (starts || !events) {
        reconcileNativeToolPreambles(state, run.runId, usesSnapshotText ? text : "", starts);
      }
    },
  );
}
