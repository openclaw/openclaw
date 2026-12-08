import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { attachAgentCallControl, createAgentCall } from "./realtime-agent-calls.js";
import { parseAgentCallsEndpoint } from "./realtime-agent-endpoint.js";

const endpoint = "https://voice.example/v1/realtime/calls";
const call = {
  endpoint,
  apiKey: "test-key",
  model: "voice/live",
  sdp: "example-offer",
  instructions: "Speak clearly",
  signal: new AbortController().signal,
};
class ControllerSocket extends EventEmitter {
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.emit("close", code, Buffer.alloc(0));
  }
  event(type: string, fields = {}) {
    this.emit("message", Buffer.from(JSON.stringify({ type, ...fields })), false);
  }
}

describe("agent calls", () => {
  it("exchanges multipart SDP using only the dedicated key and attaches to the returned call", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(url.toString()).toBe(endpoint + "?model=voice%2Flive");
      expect(init?.headers).toEqual({ Authorization: "Bearer test-key" });
      expect(init?.redirect).toBe("error");
      expect(init?.body).toBeInstanceOf(FormData);
      if (!(init?.body instanceof FormData)) {
        throw new Error("missing call");
      }
      expect(Object.fromEntries(init.body)).toEqual({
        sdp: call.sdp,
        session: JSON.stringify({ mode: "agent", instructions: call.instructions }),
      });
      return new Response("example-answer", {
        headers: { location: "/v1/realtime/calls/opaque", "content-type": "application/sdp" },
      });
    });
    await expect(createAgentCall({ ...call, fetchImpl })).resolves.toEqual({
      answerSdp: "example-answer",
      controlUrl: "wss://voice.example/v1/realtime/calls/opaque/control",
    });
  });
  it.each([
    "https://unrelated.example/v1/realtime/calls/token",
    "//unrelated.example/calls/token",
    "/v1/realtime/calls/%2e%2e",
    "/another/token",
    "/v1/realtime/calls/a/redirect",
    "/v1/realtime/calls/abc?secret=x",
  ])("rejects a control location outside the configured allocation: %s", async (location) => {
    await expect(
      createAgentCall({
        ...call,
        fetchImpl: async () =>
          new Response("example-answer", {
            headers: { location, "content-type": "application/sdp" },
          }),
      }),
    ).rejects.toThrow("local call handle");
  });
  it("rejects unsafe endpoints and counts instruction bytes before sending", async () => {
    for (const url of [
      "http://voice.example/calls",
      "https://user:password@voice.example/calls",
      endpoint + "?secret=x",
      endpoint + "#key",
    ]) {
      expect(() => parseAgentCallsEndpoint(url)).toThrow("HTTPS");
    }
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      createAgentCall({ ...call, instructions: "ä".repeat(4097), fetchImpl }),
    ).rejects.toThrow("8 KiB");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("holds the microphone on reconnect and reuses an in-flight consult result after replay", async () => {
    vi.useFakeTimers();
    const sockets: ControllerSocket[] = [];
    const result = Promise.withResolvers<{ text: string }>();
    const runAgentConsult = vi.fn(() => result.promise);
    const onReady = vi.fn(),
      onUnavailable = vi.fn(),
      onError = vi.fn();
    const control = attachAgentCallControl({
      controlUrl: "wss://voice.example/v1/realtime/calls/opaque/control",
      apiKey: "dedicated",
      initialContext: "A short introduction",
      runAgentConsult,
      onReady,
      onUnavailable,
      onError,
      onClose: vi.fn(),
      createSocket(url, options) {
        expect(url).toBe("wss://voice.example/v1/realtime/calls/opaque/control");
        expect(options.headers).toEqual({ Authorization: "Bearer dedicated" });
        const socket = new ControllerSocket();
        sockets.push(socket);
        return socket;
      },
    });
    try {
      const first = sockets[0]!;
      first.event("controller.registered");
      first.event("provider.ready");
      expect(onReady).not.toHaveBeenCalled();
      expect(first.sent).toEqual([]);
      first.event("agent.ready");
      expect(first.sent).toEqual([
        { type: "session.context.append", text: "A short introduction" },
      ]);
      const request = { request_id: "req1", task: "Find my next train" };
      first.event("delegation.created", request);
      await Promise.resolve();
      first.close(1001);
      expect(onUnavailable).toHaveBeenCalledOnce();
      expect(() => control.sendUserMessage("wait")).toThrow("not ready");
      await vi.advanceTimersByTimeAsync(250);
      const second = sockets[1]!;
      second.event("controller.registered");
      second.event("agent.ready");
      second.event("delegation.created", request);
      result.resolve({ text: "Platform 3" });
      await vi.advanceTimersByTimeAsync(0);
      const answer = { type: "delegation.result", request_id: "req1", text: "Platform 3" };
      expect(second.sent).toEqual([answer]);
      second.event("delegation.ack", { request_id: "req1" });
      second.event("delegation.created", request);
      expect(second.sent).toEqual([answer, answer]);
      expect(runAgentConsult).toHaveBeenCalledOnce();
      expect(onReady).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      control.close();
      vi.useRealTimers();
    }
  });
});
