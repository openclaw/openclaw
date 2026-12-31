import { expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import {
  coldMarker,
  expectColdRecovery,
  readColdHistory,
} from "./cold-restart-history.test-support.js";

const refusal = {
  code: "UNAVAILABLE",
  message: "session run changed while reading history; reload the conversation",
  retryable: true,
  retryAfterMs: 250,
  details: { method: "chat.history" },
};

it("waits for the advertised interval on each invalidated history read", async ({ signal }) => {
  vi.useFakeTimers();
  try {
    const read = vi
      .fn()
      .mockRejectedValueOnce(new GatewayClientRequestError(refusal))
      .mockRejectedValueOnce(new GatewayClientRequestError({ ...refusal, retryAfterMs: 400 }))
      .mockResolvedValue("stable");
    const result = readColdHistory(read, signal);
    await vi.advanceTimersByTimeAsync(249);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("stable");
  } finally {
    vi.useRealTimers();
  }
});

it("surfaces the first refusal after three failed reads", async ({ signal }) => {
  const first = new GatewayClientRequestError({ ...refusal, retryAfterMs: 1 });
  const read = vi
    .fn()
    .mockRejectedValueOnce(first)
    .mockRejectedValue(new GatewayClientRequestError({ ...refusal, retryAfterMs: 1 }));
  await expect(readColdHistory(read, signal)).rejects.toBe(first);
  expect(read).toHaveBeenCalledTimes(3);
});

it.each([
  { message: "session changed while reading history; reload the conversation" },
  { message: "session history is busy; retry shortly" },
  { code: "FORBIDDEN" },
  { retryable: false },
  { details: { method: "chat.send" } },
  { retryAfterMs: 60_000 },
])("does not retry unrelated or unsafe refusals: %j", async (overrides) => {
  const signal = new AbortController().signal;
  const error = new GatewayClientRequestError({ ...refusal, ...overrides });
  const read = vi.fn().mockRejectedValue(error);
  await expect(readColdHistory(read, signal)).rejects.toBe(error);
  expect(read).toHaveBeenCalledTimes(1);
});

it("requires a consumed receipt, empty queue and exactly one ordered pair", () => {
  const messages = ["user", "assistant"].map((role) => ({
    role,
    content: [{ type: "text", text: coldMarker }],
  }));
  const history = {
    messages,
    inputReceipts: [{ runId: "queued", state: "consumed" }],
    pendingInputs: { items: [] },
  };
  expectColdRecovery(history, "queued");
  for (const invalid of [
    { inputReceipts: [] },
    { pendingInputs: { items: [{}] } },
    { messages: messages.toReversed() },
    { messages: [...messages, ...messages] },
  ]) {
    expect(() => expectColdRecovery({ ...history, ...invalid }, "queued")).toThrow();
  }
});
