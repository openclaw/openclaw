import {
  TerminalStates,
  type CallRecord,
  type CallState,
  type OutboundCallOptions,
} from "../types.js";

export const callResultTargets = new WeakMap<
  CallRecord,
  NonNullable<OutboundCallOptions["resultTarget"]>
>();

const ConversationStates = new Set<CallState>(["speaking", "listening"]);

const StateOrder: readonly CallState[] = [
  "initiated",
  "ringing",
  "answered",
  "active",
  "speaking",
  "listening",
];

export function transitionState(call: CallRecord, newState: CallState): void {
  if (call.state === newState || TerminalStates.has(call.state)) {
    return;
  }

  if (
    TerminalStates.has(newState) ||
    (ConversationStates.has(call.state) && ConversationStates.has(newState)) ||
    StateOrder.indexOf(newState) > StateOrder.indexOf(call.state)
  ) {
    call.state = newState;
  }
}

export function addTranscriptEntry(
  call: CallRecord,
  speaker: "bot" | "user",
  text: string,
  timestamp = Date.now(),
): void {
  call.transcript.push({
    timestamp,
    speaker,
    text,
    isFinal: true,
  });
  call.transcript.sort((a, b) => a.timestamp - b.timestamp);
}

export function copyCallRecord(call: CallRecord): CallRecord {
  return {
    ...call,
    transcript: [...call.transcript],
    processedEventIds: [...call.processedEventIds],
    ...(call.metadata ? { metadata: { ...call.metadata } } : {}),
  };
}
