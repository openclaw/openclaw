import { expect, it } from "vitest";
import { parseSessionPendingInputMessage } from "../config/sessions/session-pending-input-value.js";
import type { PersistedUserTurnMessage } from "../sessions/user-turn-input.types.js";
import {
  readQueuedSessionsSendSource,
  withQueuedSessionsSendDelivery,
} from "./queued-chat-input-admission.js";

it("retains a global sender through stored input without guessing a missing agent", () => {
  const message = {
    role: "user",
    content: [{ type: "text", text: "Guidance" }],
    timestamp: 1,
    provenance: {
      kind: "inter_session",
      sourceTool: "sessions_send",
      sourceSessionKey: "global",
    },
  } satisfies PersistedUserTurnMessage;
  const stored = parseSessionPendingInputMessage(
    JSON.stringify(withQueuedSessionsSendDelivery(message, {}, "sender", false)),
  );
  expect(readQueuedSessionsSendSource(stored)).toEqual({
    agentId: "sender",
    sessionKey: "global",
  });
  expect(readQueuedSessionsSendSource(message)).toBeUndefined();
  expect(
    readQueuedSessionsSendSource({
      ...message,
      provenance: { ...message.provenance, sourceSessionKey: "agent:sender:main" },
    }),
  ).toEqual({ agentId: "sender", sessionKey: "agent:sender:main" });
});
