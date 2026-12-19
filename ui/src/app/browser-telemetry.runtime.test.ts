/* @vitest-environment jsdom */
import { faro, type OTELApi } from "@grafana/faro-web-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { traceGatewayRequest } from "../api/gateway-request-trace.ts";
import { createInteractionTracker, startBrowserTelemetry } from "./browser-telemetry.runtime.ts";
import type { ApplicationGateway } from "./gateway.ts";

type FakeSpan = { name: string; startTime?: number; endTime?: number; ended: number };

function fakeOtel() {
  const spans: FakeSpan[] = [];
  const tracer = {
    startSpan: (name: string, options: { startTime?: number }) => {
      const span: FakeSpan = { name, startTime: options.startTime, ended: 0 };
      spans.push(span);
      return {
        end: (endTime?: number) => {
          span.ended += 1;
          span.endTime = endTime;
        },
        isRecording: () => true,
        spanContext: () => ({ traceId: "t", spanId: span.name }),
      };
    },
  };
  const api = {
    trace: { setSpan: (_context: unknown, span: unknown) => ({ parent: span }) },
    context: { active: () => ({}) },
  };
  return {
    spans,
    tracer: () => tracer as unknown as ReturnType<OTELApi["trace"]["getTracer"]>,
    otel: () => api as unknown as OTELApi,
  };
}

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) {
    stop();
  }
  vi.useRealTimers();
});

function track() {
  vi.useFakeTimers();
  const otel = fakeOtel();
  const tracker = createInteractionTracker("", otel.tracer, otel.otel);
  stops.push(() => tracker.stop());
  return { ...otel, tracker };
}

describe("Control UI interaction tracker", () => {
  it("parents requests started by a click and ends the click span at the last request", () => {
    const { spans, tracker } = track();
    const button = document.body.appendChild(document.createElement("button"));
    button.click();

    const first = tracker.claim();
    vi.advanceTimersByTime(100);
    const second = tracker.claim();
    expect(first.context).toBeDefined();
    expect(second.context).toBe(first.context);
    expect(spans.map(({ name }) => name)).toEqual(["ui.click"]);

    vi.advanceTimersByTime(400);
    first.release();
    vi.advanceTimersByTime(300);
    second.release();
    const lastEnd = Date.now();
    vi.advanceTimersByTime(300);
    expect(spans[0]).toMatchObject({ ended: 1, endTime: lastEnd });
    expect(tracker.claim().context).toBeUndefined();
  });

  it("stops admitting requests one idle window after the click while a slow request runs", () => {
    const { spans, tracker } = track();
    document.body.appendChild(document.createElement("button")).click();
    const slow = tracker.claim();
    expect(slow.context).toBeDefined();

    vi.advanceTimersByTime(2_000);
    const refresh = tracker.claim();
    expect(refresh.context).toBeUndefined();
    refresh.release();
    slow.release();
    const slowEnd = Date.now();
    vi.advanceTimersByTime(300);
    expect(spans).toMatchObject([{ name: "ui.click", ended: 1, endTime: slowEnd }]);
  });

  it("ends a click at the cap while its request is still open, once", () => {
    const { spans, tracker } = track();
    document.body.appendChild(document.createElement("button")).click();
    const request = tracker.claim();
    const startTime = Date.now();

    vi.advanceTimersByTime(10_000);
    expect(spans[0]).toMatchObject({ ended: 1, endTime: startTime + 10_000 });
    vi.advanceTimersByTime(5_000);
    request.release();
    vi.advanceTimersByTime(300);
    expect(spans[0]).toMatchObject({ ended: 1, endTime: startTime + 10_000 });
  });

  it("keeps an error on the click that was open when it was raised", async () => {
    vi.useFakeTimers();
    const batches: unknown[] = [];
    const gateway = {
      snapshot: {
        phase: "connected",
        client: { request: async (_method: string, batch: unknown) => batches.push(batch) },
      },
      subscribe: () => () => {},
    } as unknown as ApplicationGateway;
    stops.push(
      startBrowserTelemetry({
        gateway,
        basePath: "",
        sampleRate: 1,
        appVersion: null,
        onTracingOff: () => {},
      }),
    );
    const button = document.body.appendChild(document.createElement("button"));

    button.click();
    const first = traceGatewayRequest("chat.send");
    vi.advanceTimersByTime(50);
    faro.api.pushError(new Error("boom"));
    vi.advanceTimersByTime(50);
    button.click();
    const second = traceGatewayRequest("sessions.list");
    await vi.advanceTimersByTimeAsync(300);

    const traceIdOf = (trace: { traceparent: string } | undefined) =>
      trace?.traceparent.split("-")[1];
    expect(traceIdOf(first)).toBeDefined();
    expect(traceIdOf(second)).not.toBe(traceIdOf(first));
    const errors = batches.flatMap(
      (batch) =>
        (batch as { exceptions?: Array<{ trace?: { trace_id: string } }> }).exceptions ?? [],
    );
    expect(errors.map(({ trace }) => trace?.trace_id)).toEqual([traceIdOf(first)]);
  });

  it.each(["click", "submit", "keydown"])(
    "captures %s before the target and releases it on stop",
    (type) => {
      const { tracker, spans } = track();
      const target = document.body;
      const fire = () =>
        target.dispatchEvent(
          type === "keydown" ? new KeyboardEvent(type, { key: "Enter" }) : new Event(type),
        );
      fire();
      const request = tracker.claim();
      expect(request.context).toBeDefined();
      request.release();
      tracker.stop();
      fire();
      expect(tracker.claim().context).toBeUndefined();
      expect(spans).toMatchObject([{ name: `ui.${type}`, ended: 1 }]);
    },
  );

  it("exports nothing for clicks and keys that start no request", () => {
    const { spans, tracker } = track();
    document.body.click();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    vi.advanceTimersByTime(300);
    expect(tracker.claim().context).toBeUndefined();
    expect(spans).toEqual([]);
  });
});
