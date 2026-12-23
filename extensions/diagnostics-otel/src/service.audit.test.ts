import {
  type DiagnosticEventPayload,
  hasPendingInternalDiagnosticEvent,
  onDiagnosticEvent,
  onInternalDiagnosticEvent,
  emitDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  waitForDiagnosticEventsDrained,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { emitInternalDiagnosticEventForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, expectTypeOf, onTestFinished, test } from "vitest";
import {
  collectTestMetrics,
  installRealOtelSdkTestHarness,
  installTestMeter,
} from "./service.real-sdk.test-support.js";
import { startOtelService, stopStartedOtelServices } from "./service.test-helpers.js";

installRealOtelSdkTestHarness();

function sample(accepted: number) {
  return {
    type: "audit.health" as const,
    rows: {
      accepted,
      rejected_full: 2,
      rejected_stopped: 0,
      rejected_invalid: 1,
      acknowledged: accepted - 2,
      failed: 0,
      unconfirmed: 1,
      shutdown: 1,
    },
    retrySchedules: 3,
    unknownOutcomes: 3,
    maintenanceErrors: 1,
    writers: 1,
    pendingRequests: 1,
    pendingRows: 2,
    inFlightRows: 2,
    retryingWriters: 0,
    oldestPendingMs: 125,
    bufferedRunStarts: 4,
    pendingRunTerminals: 1,
    oldestBufferedStartMs: 250,
  };
}

test("exports internal audit snapshots without recounting replay or same-meter service restart", async () => {
  expectTypeOf<Extract<DiagnosticEventPayload, { type: "audit.health" }>>().toBeNever();
  expectTypeOf<
    Parameters<Parameters<typeof onDiagnosticEvent>[0]>[0]
  >().toEqualTypeOf<DiagnosticEventPayload>();
  expectTypeOf<
    Parameters<Parameters<typeof onInternalDiagnosticEvent>[0]>[0]
  >().toEqualTypeOf<DiagnosticEventPayload>();
  expectTypeOf<
    Parameters<Parameters<typeof hasPendingInternalDiagnosticEvent>[0]>[0]
  >().toEqualTypeOf<DiagnosticEventPayload>();
  const received: string[] = [];
  onTestFinished(
    onInternalDiagnosticEvent((event: DiagnosticEventPayload) => received.push(event.type)),
  );
  const first = installTestMeter();
  const start = (prefix = "openclaw.") =>
    startOtelService({
      traces: false,
      metrics: true,
      configure: (ctx) => {
        ctx.config.diagnostics!.otel!.metricNamePrefix = prefix;
      },
    });

  await start();
  Reflect.apply(emitDiagnosticEvent, undefined, [sample(900)]);
  Reflect.apply(emitTrustedDiagnosticEventWithPrivateData, undefined, [sample(900), {}]);
  await waitForDiagnosticEventsDrained();
  expect(await collectTestMetrics(first.reader, "openclaw.audit.")).toEqual([]);

  const verify = async (accepted: number, prefix = "openclaw.") => {
    await waitForDiagnosticEventsDrained();
    const metrics = await collectTestMetrics(first.reader, `${prefix}audit.`);
    const rows = metrics.find((metric) => metric.descriptor.name === `${prefix}audit.writer.rows`);
    expect(rows?.dataPoints.find((point) => point.attributes.outcome === "accepted")?.value).toBe(
      accepted,
    );
    expect(
      rows?.dataPoints.find((point) => point.attributes.outcome === "unconfirmed")?.value,
    ).toBe(1);
    expect(rows?.dataPoints).toHaveLength(8);
    expect(
      metrics.find((metric) => metric.descriptor.name === `${prefix}audit.writer.pending_rows`)
        ?.dataPoints[0]?.value,
    ).toBe(2);
    expect(
      metrics.find((metric) => metric.descriptor.name === `${prefix}audit.writer.oldest_pending_ms`)
        ?.dataPoints[0]?.value,
    ).toBe(125);
    expect(
      metrics.find((metric) => metric.descriptor.name === `${prefix}audit.buffered_run_starts`)
        ?.dataPoints[0]?.value,
    ).toBe(4);
  };

  emitInternalDiagnosticEventForTest(sample(6));
  emitInternalDiagnosticEventForTest(sample(6));
  const inspected: string[] = [];
  hasPendingInternalDiagnosticEvent((event: DiagnosticEventPayload) => {
    inspected.push(event.type);
    return false;
  });
  expect.soft(inspected).not.toContain("audit.health");
  await verify(6);
  expect(received).not.toContain("audit.health");
  await stopStartedOtelServices();
  await start();
  emitInternalDiagnosticEventForTest(sample(8));
  await verify(8);
  await stopStartedOtelServices();
  await start("alternate.");
  emitInternalDiagnosticEventForTest(sample(8));
  await verify(8, "alternate.");

  await stopStartedOtelServices();
  const second = installTestMeter();
  await start();
  emitInternalDiagnosticEventForTest(sample(9));
  await waitForDiagnosticEventsDrained();
  const metrics = await collectTestMetrics(second.reader, "openclaw.audit.writer.rows");
  expect(
    metrics[0]?.dataPoints.find((point) => point.attributes.outcome === "accepted")?.value,
  ).toBe(9);
});
