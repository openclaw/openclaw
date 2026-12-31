import { expect } from "vitest";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";

export const coldMarker = "COLD_QUEUED_RECOVERED";

export function expectColdRecovery(
  history: {
    inputReceipts?: { runId: string; state: string }[];
    pendingInputs?: { items: unknown[] };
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
