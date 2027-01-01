import { expect, it } from "vitest";
import { coldMarker, expectColdRecovery } from "./cold-restart-history.test-support.js";

it("requires a consumed receipt, empty queue and exactly one ordered pair", () => {
  const messages = ["user", "assistant"].map((role) => ({
    role,
    __openclaw: { runId: "queued" },
    content: [
      { type: "text", text: role === "assistant" ? `${coldMarker} ${coldMarker}` : coldMarker },
    ],
  }));
  const history = {
    messages,
    inputReceipts: [{ runId: "queued", state: "consumed" }],
    pendingInputs: { items: [], total: 0, queuedCount: 0 },
  };
  expectColdRecovery(history, "queued");
  for (const invalid of [
    { inputReceipts: [] },
    { inputReceipts: [{ runId: "queued", state: "pending" }] },
    { messages: messages.slice(0, 1) },
    { pendingInputs: { ...history.pendingInputs, items: [{}] } },
    { pendingInputs: { ...history.pendingInputs, queuedCount: 1 } },
    { pendingInputs: { ...history.pendingInputs, total: 1 } },
    {
      messages: [
        ...messages,
        { role: "assistant", __openclaw: { runId: "queued" }, content: "Recovered" },
      ],
    },
    { messages: messages.toReversed() },
    { messages: [...messages, ...messages.slice(1)] },
    { messages: [...messages.slice(0, 1), ...messages] },
  ]) {
    expect(() => expectColdRecovery({ ...history, ...invalid }, "queued")).toThrow();
  }
});
