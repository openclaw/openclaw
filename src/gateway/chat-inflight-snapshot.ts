import type { AgentEventPayload } from "../infra/agent-events.js";
import { readChatRunProgressEvents } from "./server-chat-progress-snapshot.js";
import type { ChatRunPlanSnapshot, ChatRunState } from "./server-chat-state.js";

export type InFlightRunSnapshot = {
  runId: string;
  text: string;
  /** The complete tail accounts for transcript handoff through this connection's event sequence. */
  textThroughEventSeq?: number;
  /** Delivered rows own the pre-tool prefix, joined by blank lines; text is the remaining suffix. */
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
  const plan = run?.planSnapshot;
  const events = readChatRunProgressEvents(
    run?.progressSnapshot,
    run?.assistantScope && !projected.suppress ? run.display?.toolTextAfterSeq : undefined,
  );
  return {
    runId: params.runId,
    text: projected.suppress ? "" : projected.text,
    ...(textThroughEventSeq === undefined ? {} : { textThroughEventSeq }),
    ...(params.startedAtMs === undefined ? {} : { startedAt: params.startedAtMs }),
    ...(plan ? { plan } : {}),
    ...(events?.length ? { events } : {}),
  };
}
