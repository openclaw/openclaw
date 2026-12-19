/* @vitest-environment jsdom */
import { faro } from "@grafana/faro-web-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { traceGatewayRequest } from "../api/gateway-request-trace.ts";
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

it("keeps an error on the click that was open when it was raised", async () => {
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
    (batch) => (batch as { exceptions?: Array<{ trace?: { trace_id: string } }> }).exceptions ?? [],
  );
  expect(errors.map(({ trace }) => trace?.trace_id)).toEqual([traceIdOf(first)]);
});
