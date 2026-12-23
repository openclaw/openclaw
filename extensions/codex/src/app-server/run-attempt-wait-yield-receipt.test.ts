import { setImmediate as tick } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { CodexNativeSubagentDeliveryReceipts } from "./native-subagent-delivery-receipts.js";
import {
  createTerminalReleaseHarness,
  scope,
  terminalYieldResult,
} from "./run-attempt-lifecycle-controller.test-harness.js";

type Harness = ReturnType<typeof createTerminalReleaseHarness>;
function receiptFixture(h: Harness) {
  const receipts = new CodexNativeSubagentDeliveryReceipts();
  const consume = vi.fn();
  receipts.record("first", ["worker"], "reading");
  function observe(id: string, callId?: string, result = "reading") {
    const ids = receipts.observe(
      [{ id, agentPath: "worker", result }],
      undefined,
      (assignment, confirm) =>
        h.stageReceipt(scope.threadId, scope.turnId, callId, assignment, () => {
          for (const runId of confirm()) {
            consume(runId);
          }
        }),
    );
    for (const runId of ids) {
      consume(runId);
    }
  }
  return { receipts, consume, observe };
}
const output = (h: Harness, id: string) =>
  h.notifyRawItem({ type: "function_call_output", call_id: id, output: "reading" });

it.each(["before close", "after close"] as const)(
  "keeps an unsampled eager wait owed when its sibling yield ends the turn (%s)",
  async (order) => {
    await using h = createTerminalReleaseHarness({ yieldDetected: true });
    const { receipts, consume, observe } = receiptFixture(h);
    await h.notifyRawCall("w", "wait_agent");
    if (order === "before close") {
      observe("wait", "w");
    }
    await h.notifyRawCall("call-yield", "sessions_yield");
    await h.finishResponse();
    if (order === "after close") {
      observe("wait", "w");
    }
    await output(h, "w");
    observe("mailbox");
    expect(receipts.received("first")).toBe(false);
    h.controller.recordDynamicToolResult(terminalYieldResult(true));
    await tick();
    expect(h.state.completed).toBe(true);
    observe("late");
    expect(consume).not.toHaveBeenCalled();
    expect(receipts.received("first")).toBe(false);
  },
);

it("keeps an unpaired wait on its original path when a streaming response closes", async () => {
  await using h = createTerminalReleaseHarness();
  const { observe, consume } = receiptFixture(h);
  await h.notifyRawCall("w", "wait_agent");
  observe("wait", "w");
  expect(consume).not.toHaveBeenCalled();
  await h.finishResponse();
  expect(consume.mock.calls).toEqual([["first"]]);
});

it.each(["declined", "rewritten", "wrong output", "interrupted"] as const)(
  "qualifies a paired wait only on an intact subsequent foreground step: %s",
  async (mode) => {
    await using h = createTerminalReleaseHarness();
    const { observe, consume } = receiptFixture(h);
    await h.notifyRawCall("w", "wait_agent");
    await h.notifyRawCall("call-yield", "sessions_yield");
    await h.finishResponse();
    observe("wait", "w");
    await output(h, mode === "wrong output" ? "other" : "w");
    const declined = terminalYieldResult(true);
    h.controller.recordDynamicToolResult({
      ...declined,
      response: { ...declined.response, terminate: false },
    });
    await tick();
    expect(h.state.completed).toBe(false);
    if (mode === "rewritten") {
      await h.notify({ method: "thread/compacted", params: scope });
    }
    if (mode === "interrupted") {
      h.runAbortController.abort(new Error("Transport interrupted"));
    }
    await h.notifyRawCall("next", "read");
    observe("late");
    expect(consume.mock.calls).toEqual(mode === "declined" ? [["first"]] : []);
  },
);

it.each(["reading", "different"])(
  "never promotes a provisional receipt onto a successor: %s",
  async (result) => {
    await using h = createTerminalReleaseHarness();
    const { observe, consume, receipts } = receiptFixture(h);
    await h.notifyRawCall("w", "wait_agent");
    await h.notifyRawCall("call-yield", "sessions_yield");
    await h.finishResponse();
    observe("wait", "w");
    await output(h, "w");
    receipts.dropInterrupted("first");
    receipts.record("second", ["worker"], result);
    await h.notifyRawCall("next", "read");
    observe("wait", "w");
    expect(consume).not.toHaveBeenCalled();
    expect(receipts.received("second")).toBe(false);
    observe("new-wait", "new", result);
    expect(consume.mock.calls).toEqual([["second"]]);
  },
);

it("does not reopen a worker that was already acknowledged by the original turn", async () => {
  await using h = createTerminalReleaseHarness({ yieldDetected: true });
  const { receipts, observe, consume } = receiptFixture(h);
  observe("sampled");
  await h.notifyRawCall("w", "wait_agent");
  await h.notifyRawCall("call-yield", "sessions_yield");
  await h.finishResponse();
  observe("wait", "w");
  await output(h, "w");
  h.controller.recordDynamicToolResult(terminalYieldResult(true));
  await tick();
  expect(receipts.received("first")).toBe(true);
  expect(consume.mock.calls).toEqual([["first"]]);
});
