import type { AgentAssistantSourceReceipt, AgentEventPayload } from "../infra/agent-events.js";
import { readChatRunProgressEvents } from "./server-chat-progress-snapshot.js";
import type { ChatRunPlanSnapshot, ChatRunState } from "./server-chat-state.js";

export const nativeReplySource = Symbol("native reply source");

export type InFlightRunSnapshot = {
  [nativeReplySource]?: AgentAssistantSourceReceipt["nativeReplies"];
  runId: string;
  text: string;
  textThroughEventSeq?: number;
  textFromMessage?: number | number[];
  startedAt?: number;
  plan?: ChatRunPlanSnapshot;
  events?: AgentEventPayload[];
};

export function projectInFlightRunSnapshot(params: {
  chatRunState: Pick<ChatRunState, "resolveBuffer" | "runs">;
  runId: string;
  startedAtMs?: number;
  captureEventSeq?: (group?: AbortSignal) => number | undefined;
}): InFlightRunSnapshot {
  const run = params.chatRunState.runs.get(params.runId);
  const textThroughEventSeq = run?.liveTextEpoch?.transcriptHandoff
    ? params.captureEventSeq?.(run.liveTextGroup?.signal)
    : undefined;
  const projected = params.chatRunState.resolveBuffer(params.runId);
  const item = run?.assistantItems?.get(run.assistantOccurrenceId);
  const nativeReplies =
    !run?.rawOffset && item?.start === 0 && !item.committed
      ? item.source?.nativeReplies
      : undefined;
  const plan = run?.planSnapshot;
  const events = readChatRunProgressEvents(
    run?.progressSnapshot,
    run?.assistantScope && !projected.suppress ? run.display?.toolTextAfterSeq : undefined,
  );
  return {
    runId: params.runId,
    ...(nativeReplies?.size ? { [nativeReplySource]: nativeReplies } : {}),
    text: projected.suppress ? "" : projected.text,
    ...(textThroughEventSeq === undefined ? {} : { textThroughEventSeq }),
    ...(params.startedAtMs === undefined ? {} : { startedAt: params.startedAtMs }),
    ...(plan ? { plan } : {}),
    ...(events?.length ? { events } : {}),
  };
}
