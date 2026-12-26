import { setImmediate } from "node:timers/promises";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import type { JsonValue } from "./protocol.js";
import { createClientHarness } from "./test-support.js";

const clients: CodexAppServerClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) {
    client.close();
  }
  vi.restoreAllMocks();
});

describe("Codex inbound request lifetime", () => {
  it.each([
    { callId: "call-1", calls: 1, reply: "inputAudio" },
    { callId: "call-2", calls: 2, reply: "inputText" },
  ])(
    "sends one $reply reply when a pending request id repeats with $callId",
    async ({ callId, calls, reply }) => {
      const harness = createClientHarness();
      clients.push(harness.client);
      const audio = { type: "inputAudio", audioUrl: "data:audio/wav;base64,AAAA" };
      const text = { type: "inputText", text: "Read audio" };
      const handler = vi
        .fn<(request: unknown, signal?: AbortSignal) => JsonValue>()
        .mockReturnValueOnce({ success: true, contentItems: [audio] })
        .mockReturnValue({ success: true, contentItems: [text] });
      harness.client.addRequestHandler(handler);
      for (const id of ["call-1", callId]) {
        harness.send({
          id: 7,
          method: "item/tool/call",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            callId: id,
            namespace: null,
            tool: "read",
            arguments: { path: "clip.wav" },
          },
        });
      }
      await setImmediate();
      expect(harness.writes.map((line) => JSON.parse(line) as unknown)).toEqual([
        { id: 7, result: { success: true, contentItems: [reply === "inputAudio" ? audio : text] } },
      ]);
      expect(handler).toHaveBeenCalledTimes(calls);
      expect(handler.mock.calls[0]?.[1]?.aborted).toBe(calls === 2);
    },
  );

  it.each([
    { method: "item/commandExecution/requestApproval", outcome: "answer" },
    { method: "item/tool/call", outcome: "error" },
  ])(
    "resolves only the exact thread and typed request id, suppressing a late $outcome for $method",
    async ({ method, outcome }) => {
      const harness = createClientHarness();
      clients.push(harness.client);
      const warn = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => {});
      const response = createDeferred<JsonValue>();
      const signals = new Map<string | number, AbortSignal | undefined>();
      harness.client.addRequestHandler((request, signal) => {
        signals.set(request.id, signal);
        return request.id === 7 ? response.promise : new Promise<never>(() => {});
      });
      for (const id of [7, "7"]) {
        harness.send({ id, method, params: { threadId: "thread-1" } });
      }
      harness.send({
        method: "serverRequest/resolved",
        params: { threadId: "other-thread", requestId: 7 },
      });
      expect(signals.get(7)?.aborted).toBe(false);
      harness.send({
        method: "serverRequest/resolved",
        params: { threadId: "thread-1", requestId: 7 },
      });
      expect(signals.get(7)?.aborted).toBe(true);
      expect(signals.get("7")?.aborted).toBe(false);
      expect(harness.writes).toEqual([]);
      if (outcome === "answer") {
        response.resolve({ decision: "accept" });
      } else {
        response.reject(new Error("late handler failure"));
      }
      await setImmediate();
      expect(harness.writes).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("aborts pending handlers when the physical client closes", async () => {
    const harness = createClientHarness();
    clients.push(harness.client);
    let requestSignal: AbortSignal | undefined;
    const response = createDeferred<JsonValue>();
    harness.client.addRequestHandler((_request, signal) => {
      requestSignal = signal;
      return response.promise;
    });
    harness.send({
      id: "pending",
      method: "item/tool/requestUserInput",
      params: { threadId: "thread-1" },
    });
    harness.client.close();
    expect(requestSignal?.aborted).toBe(true);
    response.resolve({ answers: {} });
    await setImmediate();
    expect(harness.writes).toEqual([]);
  });
});
