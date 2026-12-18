import { expect } from "vitest";
import type { WebSocket } from "ws";
import { onceMessage } from "./test-helpers.server.js";

export function waitForSessionEvent(
  ws: WebSocket,
  event: string,
  fields: { sessionKey: string; reason?: string; runId?: string; state?: string },
  timeout?: number | AbortSignal,
) {
  const payload = expect.objectContaining(fields);
  return onceMessage(
    ws,
    (message) =>
      message.type === "event" &&
      message.event === event &&
      payload.asymmetricMatch(message.payload),
    timeout,
  );
}
