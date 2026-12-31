import { expect } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { sleep } from "../utils/sleep.js";

export const coldMarker = "COLD_QUEUED_RECOVERED";

export async function readColdHistory<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let first: GatewayClientRequestError | undefined;
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (
        !(error instanceof GatewayClientRequestError) ||
        error.code !== "UNAVAILABLE" ||
        !error.retryable ||
        error.message !== "session run changed while reading history; reload the conversation" ||
        !error.details ||
        typeof error.details !== "object" ||
        !("method" in error.details) ||
        error.details.method !== "chat.history" ||
        error.retryAfterMs === undefined ||
        !Number.isSafeInteger(error.retryAfterMs) ||
        error.retryAfterMs <= 0 ||
        error.retryAfterMs > 1000
      ) {
        throw error;
      }
      first ??= error;
      console.error("[quiet-live] cold history refused", {
        attempt,
        message: first.message,
        retryAfterMs: error.retryAfterMs,
      });
      if (attempt === 3) {
        throw first;
      }
      await sleep(error.retryAfterMs, signal);
    }
  }
}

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
    return (
      text
        ?.split(coldMarker)
        .slice(1)
        .map(() => message.role) ?? []
    );
  });
  expect(roles).toEqual(["user", "assistant"]);
}
