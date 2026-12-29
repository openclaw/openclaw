import assert from "node:assert/strict";
import type { RequestFrame } from "@openclaw/gateway-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GatewayPendingRequests } from "./pending-request.js";
import type { GatewayProtocolRequestOptions } from "./protocol-request.js";

function fixture(
  dependencies: Partial<ConstructorParameters<typeof GatewayPendingRequests>[0]> = {},
  onSend?: (frame: RequestFrame) => void,
) {
  let sequence = 0;
  const requests = new GatewayPendingRequests({
    createRequestId: () => `${sequence++}`,
    nowMs: () => Date.now(),
    ...dependencies,
  });
  const frames: string[] = [];
  const sender = {
    send: (raw: string) => {
      frames.push(raw);
      onSend?.(JSON.parse(raw) as RequestFrame);
    },
  };
  const frame = (index = 0) => {
    const raw = frames[index];
    assert(raw);
    return JSON.parse(raw) as RequestFrame;
  };
  const write = (
    params: unknown,
    options: GatewayProtocolRequestOptions = { timeoutMs: 1_000, retainSentResultOnAbort: true },
  ) => requests.request(sender, "chat.send", params, options).catch((error: unknown) => error);
  const accept = (responseTo: RequestFrame, runId: string) =>
    requests.handleResponse({ type: "res", id: responseTo.id, ok: true, payload: { runId } });
  return { requests, sender, frames, frame, write, accept };
}

function expectSettled(requests: GatewayPendingRequests) {
  expect(requests.hasPending).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
}

function refuse(
  requests: GatewayPendingRequests,
  frame: RequestFrame,
  reason: string,
  delay = 250,
) {
  requests.handleResponse({
    type: "res",
    id: frame.id,
    ok: false,
    error: {
      code: "UNAVAILABLE",
      message: "not admitted",
      retryable: true,
      retryAfterMs: delay,
      details: { reason, method: frame.method },
    },
  });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("delivers only the first successful late reply for a sent request on the same connection", async () => {
  const { requests, sender, frame, accept, frames } = fixture();
  const onLateResponse = vi.fn();
  const options = { timeoutMs: 100, onLateResponse };
  const start = (held = false) =>
    requests.request(sender, "wizard.start", {}, options, held).catch((error: unknown) => error);
  const pending = [start(), start(), start(), start(), start(true), start(), start()];
  accept(frame(4), "timely");
  refuse(requests, frame(5), "startup-sidecars");
  await vi.advanceTimersByTimeAsync(100);
  expect(await pending[4]).toMatchObject({ requestSent: false });
  expect(await pending[5]).toEqual({ runId: "timely" });
  expect(await pending[6]).toMatchObject({ requestSent: false });
  for (const result of pending.slice(0, 4)) {
    expect(await result).toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
  }
  requests.releaseHeldRequests(() => true);
  expect(frames).toHaveLength(6);
  expectSettled(requests);
  await vi.advanceTimersByTimeAsync(60_000);
  accept(frame(1), "second");
  accept(frame(1), "duplicate");
  refuse(requests, frame(2), "startup-sidecars");
  accept(frame(2), "refused");
  accept(frame(0), "first");
  accept(frame(4), "timely duplicate");
  accept(frame(5), "retry not sent");
  requests.flush(new Error("closed"));
  accept(frame(3), "disconnected");
  expect(onLateResponse.mock.calls).toEqual([[{ runId: "second" }], [{ runId: "first" }]]);
  expectSettled(requests);
});

it("bounds unconfirmed starts without dropping older replies or blocking ordinary requests", async () => {
  const { requests, sender, frame, frames, accept } = fixture();
  const onLateResponse = vi.fn();
  const options = { timeoutMs: 100, onLateResponse };
  const start = () =>
    requests.request(sender, "wizard.start", {}, options).catch((error: unknown) => error);
  const pending = Array.from({ length: 32 }, start);
  await vi.advanceTimersByTimeAsync(100);
  await Promise.all(pending);
  expectSettled(requests);
  const blocked = start();
  await vi.advanceTimersByTimeAsync(100);
  expect(await blocked).toMatchObject({ message: expect.stringMatching(/unconfirmed/i) });
  expect(frames).toHaveLength(32);
  const ordinary = requests.request(sender, "health");
  accept(frame(32), "ordinary");
  await expect(ordinary).resolves.toEqual({ runId: "ordinary" });
  accept(frame(0), "late");
  expect(onLateResponse).toHaveBeenCalledExactlyOnceWith({ runId: "late" });
  const replacement = start();
  accept(frame(33), "replacement");
  expect(await replacement).toEqual({ runId: "replacement" });
  requests.flush(new Error("closed"));
  expectSettled(requests);
});

it("backs off repeated startup refusals without shortening server hints", async () => {
  const { requests, sender, frames, frame } = fixture();
  const result = requests.request(sender, "models.list", {}, { timeoutMs: 60_000 });
  for (const delay of [500, 1_000, 2_000, 4_000, 8_000, 8_000]) {
    const count = frames.length;
    refuse(requests, frame(), "startup-sidecars", 500);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(frames).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames).toHaveLength(count + 1);
  }
  refuse(requests, frame(), "startup-sidecars", 10_000);
  const count = frames.length;
  await vi.advanceTimersByTimeAsync(9_999);
  expect(frames).toHaveLength(count);
  await vi.advanceTimersByTimeAsync(1);
  expect(frames).toHaveLength(count + 1);
  requests.handleResponse({ type: "res", id: frame().id, ok: true, payload: { models: [] } });
  await expect(result).resolves.toEqual({ models: [] });
  expectSettled(requests);
});

it.each([false, true])(
  "unblocks a ready agent after probing startup, newer pause=%s",
  async (newerPause) => {
    const { requests, frames, frame, write, accept } = fixture();
    const controller = new AbortController();
    const slow = write({ agentId: "slow" }, { timeoutMs: 10_000, signal: controller.signal });
    const ready = write({ agentId: "ready" }, { timeoutMs: 10_000 });
    const [slowRaw, readyRaw] = frames;
    const slowFrame = frame();
    const readyFrame = frame(1);
    refuse(requests, slowFrame, "startup-sidecars", 100);
    refuse(requests, readyFrame, "startup-sidecars", 200);
    await vi.advanceTimersByTimeAsync(100);
    refuse(requests, slowFrame, "gateway-suspending", 250);
    await vi.advanceTimersByTimeAsync(250);
    expect(frames).toEqual([slowRaw, readyRaw, slowRaw, slowRaw]);
    if (newerPause) {
      requests.setSuspensionPhase("draining");
    }
    refuse(requests, slowFrame, "startup-sidecars");
    if (newerPause) {
      expect(frames).toEqual([slowRaw, readyRaw, slowRaw, slowRaw]);
      requests.setSuspensionPhase("accepting");
    }
    expect(frames).toEqual([slowRaw, readyRaw, slowRaw, slowRaw, readyRaw]);
    accept(readyFrame, "ready");
    await expect(ready).resolves.toEqual({ runId: "ready" });
    controller.abort();
    await expect(slow).resolves.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(frames).toHaveLength(5);
    expectSettled(requests);
  },
);

it.each(["announced", "gateway-suspending", "gateway-restarting"])(
  "replays the original write after %s",
  async (pause) => {
    const { requests, frames, frame: readFrame, write, accept } = fixture();
    const result = write({ idempotencyKey: "original", message: "synthetic" });
    const raw = frames[0];
    const frame = readFrame();
    refuse(requests, frame, "startup-sidecars");
    if (pause === "announced") {
      requests.setSuspensionPhase("draining");
    }
    await vi.advanceTimersByTimeAsync(250);
    if (pause !== "announced") {
      expect(frames).toEqual([raw, raw]);
      refuse(requests, frame, pause);
    } else {
      expect(frames).toEqual([raw]);
    }
    expect(requests.hasPending).toBe(true);
    requests.setSuspensionPhase("accepting");
    expect(frames).toEqual(pause === "announced" ? [raw, raw] : [raw, raw, raw]);
    accept(frame, "original");
    await expect(result).resolves.toEqual({ runId: "original" });
    expectSettled(requests);
  },
);

it.each(["waiting", "synchronous refusal", "redispatched", "overdue retry"])(
  "preserves the original deadline through %s",
  async (phase) => {
    let clockOffset = 0;
    const nowMs = () => Date.now() + clockOffset;
    const {
      requests,
      frames,
      frame: readFrame,
      write,
    } = fixture({ nowMs }, (frame) => {
      if (phase === "synchronous refusal") {
        refuse(requests, frame, "startup-sidecars", 2_000);
      }
    });
    const result = write({ idempotencyKey: "original" });
    const frame = readFrame();
    if (phase !== "synchronous refusal") {
      refuse(requests, frame, "startup-sidecars", phase === "waiting" ? 2_000 : 250);
    }
    if (phase === "overdue retry") {
      clockOffset = 1_000;
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await result).toMatchObject({
      code: "CLIENT_TIMEOUT",
      timeoutMs: 1_000,
      requestSent: phase === "redispatched",
    });
    expect(frames).toHaveLength(phase === "redispatched" ? 2 : 1);
    expectSettled(requests);
  },
);

it.each([false, true])(
  "bounds opening history even if admission never finishes (dispatched: %s)",
  async (dispatched) => {
    const { requests, sender, frame, frames } = fixture();
    const pending = requests
      .request(
        sender,
        "sessions.messages.subscribe",
        { key: "main", initialHistory: { limit: 24 } },
        { timeoutMs: 1_000, initialHistoryResponseWindow: true },
        true,
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(800);
    if (dispatched) {
      requests.releaseHeldRequests(() => true);
      refuse(requests, frame(), "startup-sidecars", 500);
      await vi.advanceTimersByTimeAsync(500);
      expect(frames).toHaveLength(2);
      expect(frames[1]).toBe(frames[0]);
      await vi.advanceTimersByTimeAsync(500);
    } else {
      await vi.advanceTimersByTimeAsync(200);
      requests.releaseHeldRequests(() => true);
      expect(frames).toHaveLength(0);
    }
    expectSettled(requests);
    await expect(pending).resolves.toMatchObject({
      code: "CLIENT_TIMEOUT",
      requestSent: dispatched,
    });
  },
);

it("settles each retired request once when its timing observer shuts down again", async () => {
  const timings: string[] = [];
  const { requests } = fixture({
    nowMs: () => 0,
    onRequestTiming: ({ method }) => {
      timings.push(method);
      if (timings.length === 1) {
        requests.flush(new Error("nested shutdown"));
      }
    },
  });
  const retired = requests.request({ send: () => {} }, "session.observe", {}, { timeoutMs: null });
  void retired.catch(() => undefined);

  requests.flush(new Error("transport closed"));

  expect(timings).toEqual(["session.observe"]);
  await expect(retired).rejects.toThrow("transport closed");
  expect(requests.hasPending).toBe(false);
});

it("carries the request tracer's traceparent and ends its span at settlement", async () => {
  const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
  const ended: Array<{ method: string; ok: boolean; errorCode?: string }> = [];
  const traceRequest = vi.fn((method: string) =>
    method === "telemetry.skip"
      ? undefined
      : {
          traceparent,
          end: ({ ok, errorCode }: { ok: boolean; errorCode?: string }) =>
            ended.push({ method, ok, ...(errorCode ? { errorCode } : {}) }),
        },
  );
  const { requests, sender, frame } = fixture({ traceRequest });
  const traced = requests.request(sender, "sessions.list", {}, { timeoutMs: 1_000 });
  const untraced = requests.request(sender, "telemetry.skip", {}, { timeoutMs: 1_000 });
  expect(frame(0).traceparent).toBe(traceparent);
  expect(frame(1)).not.toHaveProperty("traceparent");
  expect(ended).toEqual([]);

  requests.handleResponse({
    type: "res",
    id: frame(0).id,
    ok: false,
    error: { code: "INVALID_REQUEST", message: "bad" },
  });
  requests.handleResponse({ type: "res", id: frame(1).id, ok: true, payload: {} });
  await expect(traced).rejects.toThrow("bad");
  await untraced;
  expect(ended).toEqual([{ method: "sessions.list", ok: false, errorCode: "INVALID_REQUEST" }]);
  expectSettled(requests);
});

it("serves the request when the tracer throws", async () => {
  const onCallbackError = vi.fn();
  const { requests, sender, frame } = fixture({
    traceRequest: () => {
      throw new Error("tracer broke");
    },
    onCallbackError,
  });
  const result = requests.request(sender, "sessions.list", {}, { timeoutMs: 1_000 });
  expect(frame(0)).not.toHaveProperty("traceparent");
  requests.handleResponse({ type: "res", id: frame(0).id, ok: true, payload: { ok: 1 } });
  await expect(result).resolves.toEqual({ ok: 1 });
  expect(onCallbackError).toHaveBeenCalledWith("trace", expect.any(Error));
});
