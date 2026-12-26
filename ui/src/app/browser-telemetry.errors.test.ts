/* @vitest-environment jsdom */
import { faro } from "@grafana/faro-web-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { captureChatSend, traceGatewayRequest } from "../api/gateway-request-trace.ts";
import { startBrowserTelemetry } from "./browser-telemetry.runtime.ts";
import { BROWSER_TELEMETRY_EXPORT_METHOD } from "./browser-telemetry.ts";
import type { ApplicationGateway } from "./gateway.ts";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) {
    stop();
  }
  vi.useRealTimers();
});

it("keeps errors on their click and stops SDK event capture", async () => {
  vi.useFakeTimers();
  const batches: unknown[] = [];
  const gateway = {
    snapshot: {
      phase: "connected",
      client: { request: async (_method: string, batch: unknown) => batches.push(batch) },
      hello: {
        features: { methods: [BROWSER_TELEMETRY_EXPORT_METHOD] },
        auth: { role: "operator", scopes: ["operator.write"] },
      },
    },
    subscribe: () => () => {},
  } as unknown as ApplicationGateway;
  const stop = startBrowserTelemetry({
    gateway,
    basePath: "",
    sampleRate: 1,
    appVersion: null,
    onTracingOff: () => {},
  });
  stops.push(stop);
  const button = document.body.appendChild(document.createElement("button"));

  button.click();
  const first = traceGatewayRequest("chat.send");
  vi.advanceTimersByTime(50);
  faro.api.pushError(new Error("boom"));
  vi.advanceTimersByTime(50);
  button.click();
  const second = traceGatewayRequest("sessions.list");
  await vi.advanceTimersByTimeAsync(300);
  faro.api.pushError(new Error("still waiting for the request"));

  const traceIdOf = (trace: { traceparent: string } | undefined) =>
    trace?.traceparent.split("-")[1];
  expect(traceIdOf(first)).toBeDefined();
  expect(traceIdOf(second)).not.toBe(traceIdOf(first));
  const errors = batches.flatMap(
    (batch) => (batch as { exceptions?: Array<{ trace?: { trace_id: string } }> }).exceptions ?? [],
  );
  expect(errors.map(({ trace }) => trace?.trace_id)).toEqual([traceIdOf(first), traceIdOf(second)]);

  button.click();
  const releaseReservation = captureChatSend("abandoned-send");
  const startedAtMs = Date.now();
  const request = traceGatewayRequest("sessions.list");
  vi.advanceTimersByTime(50);
  request?.end({
    id: "reservation-request",
    method: "sessions.list",
    ok: true,
    durationMs: 50,
    startedAtMs,
    endedAtMs: Date.now(),
  });
  await vi.advanceTimersByTimeAsync(300);
  faro.api.pushError(new Error("outside the interaction"));
  const lastError = batches
    .flatMap(
      (batch) =>
        (batch as { exceptions?: Array<{ trace?: { trace_id: string } }> }).exceptions ?? [],
    )
    .at(-1);
  expect(lastError).toBeDefined();
  expect(lastError?.trace).toBeUndefined();
  releaseReservation?.();

  const schedule = vi.spyOn(window, "setTimeout");
  const cancel = vi.spyOn(window, "clearTimeout");
  try {
    button.click();
    const pending = schedule.mock.results
      .filter((result) => result.type === "return")
      .map((result) => result.value);
    expect(pending.length).toBeGreaterThan(0);
    cancel.mockClear();
    stop();
    for (const timer of pending) {
      expect(cancel).toHaveBeenCalledWith(timer);
    }
    schedule.mockClear();
    button.click();
    expect(schedule).not.toHaveBeenCalled();
  } finally {
    schedule.mockRestore();
    cancel.mockRestore();
  }
});
