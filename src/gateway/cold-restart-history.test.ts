import { expect, it } from "vitest";
import { coldMarker, expectColdRecovery } from "./cold-restart-history.test-support.js";

it("requires a consumed receipt, empty queue and exactly one ordered pair", () => {
  const messages = ["user", "assistant"].map((role) => ({
    role,
    content: [
      { type: "text", text: role === "assistant" ? `${coldMarker} ${coldMarker}` : coldMarker },
    ],
  }));
  const history = {
    messages,
    inputReceipts: [{ runId: "queued", state: "consumed" }],
    pendingInputs: { items: [] },
  };
  expectColdRecovery(history, "queued");
  for (const invalid of [
    { inputReceipts: [] },
    { inputReceipts: [{ runId: "queued", state: "pending" }] },
    { messages: messages.slice(0, 1) },
    { pendingInputs: { items: [{}] } },
    { messages: messages.toReversed() },
    { messages: [...messages, ...messages.slice(1)] },
    { messages: [...messages.slice(0, 1), ...messages] },
  ]) {
    expect(() => expectColdRecovery({ ...history, ...invalid }, "queued")).toThrow();
  }
});
