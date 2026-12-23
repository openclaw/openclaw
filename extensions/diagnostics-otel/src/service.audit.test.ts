import {
  type DiagnosticEventPayload,
  hasPendingInternalDiagnosticEvent,
  onDiagnosticEvent,
  onInternalDiagnosticEvent,
  emitDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  waitForDiagnosticEventsDrained,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import type { OpenClawPluginServiceContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  emitInternalDiagnosticEventForTest,
  onTrustedInternalDiagnosticEvent,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, expectTypeOf, onTestFinished, test } from "vitest";
import {
  collectTestMetrics,
  installRealOtelSdkTestHarness,
  installTestMeter,
} from "./service.real-sdk.test-support.js";
import {
  auditHealthSample,
  startOtelService,
  stopStartedOtelServices,
} from "./service.test-helpers.js";

installRealOtelSdkTestHarness();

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
  expectTypeOf<
    Parameters<Parameters<typeof onTrustedInternalDiagnosticEvent>[0]>[0]
  >().toEqualTypeOf<DiagnosticEventPayload>();
  type TrustedSubscription = NonNullable<
    OpenClawPluginServiceContext["internalDiagnostics"]
  >["onEvent"];
  expectTypeOf<
    Parameters<Parameters<TrustedSubscription>[0]>[0]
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
  Reflect.apply(emitDiagnosticEvent, undefined, [auditHealthSample(900)]);
  Reflect.apply(emitTrustedDiagnosticEventWithPrivateData, undefined, [auditHealthSample(900), {}]);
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

  emitInternalDiagnosticEventForTest(auditHealthSample(6));
  emitInternalDiagnosticEventForTest(auditHealthSample(6));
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
  emitInternalDiagnosticEventForTest(auditHealthSample(8));
  await verify(8);
  await stopStartedOtelServices();
  await start("alternate.");
  emitInternalDiagnosticEventForTest(auditHealthSample(8));
  await verify(8, "alternate.");

  await stopStartedOtelServices();
  const second = installTestMeter();
  await start();
  emitInternalDiagnosticEventForTest(auditHealthSample(9));
  await waitForDiagnosticEventsDrained();
  const metrics = await collectTestMetrics(second.reader, "openclaw.audit.writer.rows");
  expect(
    metrics[0]?.dataPoints.find((point) => point.attributes.outcome === "accepted")?.value,
  ).toBe(9);
});
