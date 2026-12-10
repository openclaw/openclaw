// @vitest-environment node
import { expect, it } from "vitest";
import { createState } from "./chat-gateway.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";

it("replaces an equal unkeyed lifecycle final with its Gateway delivery receipt", () => {
  const state = createState({ chatRunId: "run-1" });
  const lifecycle = {
    role: "assistant",
    content: [{ type: "text", text: "Native answer" }],
    timestamp: 1,
  };
  const delivered = {
    ...lifecycle,
    timestamp: 2,
    provider: "openclaw",
    model: "gateway-injected",
    stopReason: "stop",
    idempotencyKey: "run-1",
  };
  const receive = (seq: number, message: typeof lifecycle) =>
    handleChatGatewayEvent(state, {
      runId: "run-1",
      sessionKey: "main",
      state: "final",
      seq,
      message,
    });
  receive(5, lifecycle);
  expect(state.chatMessages).toEqual([lifecycle]);
  receive(1, delivered);
  expect(state.chatMessages).toEqual([delivered]);

  const other = { ...delivered, idempotencyKey: "another-receipt" };
  receive(2, other);
  expect(state.chatMessages).toEqual([delivered, other]);
});
