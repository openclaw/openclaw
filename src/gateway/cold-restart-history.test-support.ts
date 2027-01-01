import { expect } from "vitest";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";

export const coldMarker = "COLD_QUEUED_RECOVERED";

export function expectColdRecovery(
  history: {
    inputReceipts?: { runId: string; state: string }[];
    pendingInputs?: { items: unknown[]; total: number; queuedCount: number };
    messages: Record<string, unknown>[];
  },
  runId: string,
) {
  expect(
    history.inputReceipts
      ?.filter((receipt) => receipt.runId === runId)
      .map((receipt) => receipt.state),
  ).toEqual(["consumed"]);
  expect(history.pendingInputs?.items).toEqual([]);
  expect(history.pendingInputs?.total).toBe(0);
  expect(history.pendingInputs?.queuedCount).toBe(0);
  const replies = history.messages.filter(
    (message) =>
      message.role === "assistant" &&
      readSessionTranscriptRunId(message) === runId &&
      extractAssistantPhaseText(message),
  );
  expect(replies.length).toBe(1);
  expect(extractAssistantPhaseText(replies[0])?.includes(coldMarker)).toBe(true);
  const roles = history.messages.flatMap((message) => {
    const text =
      message.role === "assistant"
        ? extractAssistantPhaseText(message)
        : message.role === "user"
          ? JSON.stringify(message.content)
          : undefined;
    return text?.includes(coldMarker) ? [message.role] : [];
  });
  expect(roles).toEqual(["user", "assistant"]);
}
