import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { beforeEach, expect, it, vi } from "vitest";
import {
  createExporterHealthEventEmitter,
  createPublicExporterHealthEventEmitter,
  observeOtlpExporterHealth,
  type ExporterHealthUpdate,
} from "./service-exporter-health.js";

let events: ExporterHealthUpdate[];
const publish = (event: ExporterHealthUpdate) => events.push(event);
const route = {
  exporter: "diagnostics-otel",
  signal: "logs",
  transport: "otlp-http-protobuf",
} as const;
beforeEach(() => {
  events = [];
});

function createObservedExporter(signal: ExporterHealthUpdate["signal"]) {
  const exportItems = vi.fn((_items: unknown, _callback: (result: ExportResult) => void) => {});
  const exporter = { export: exportItems, shutdown: vi.fn(async () => {}) };
  observeOtlpExporterHealth(exporter, {
    signal,
    emitExporterEvent: createExporterHealthEventEmitter(publish),
  });
  return { exporter, exportItems };
}

it("coalesces matching failures without publishing recovery", () => {
  const emit = createPublicExporterHealthEventEmitter(publish);
  const base = {
    ...route,
    reason: "emit_failed",
    errorCategory: "TypeError",
  } as const;

  emit({ ...base, status: "failure" });
  emit({ ...base, transport: "stdout", status: "failure" });
  emit({ ...base, status: "recovered" });
  emit({ ...base, transport: "stdout", status: "recovered" });
  emit({
    ...route,
    transport: "stdout",
    status: "failure",
    reason: "queue_full",
  });

  expect(events.map(({ status, reason }) => ({ status, reason }))).toEqual([
    { status: "failure", reason: "emit_failed" },
    { status: "failure", reason: "queue_full" },
  ]);
});

it("keeps the oldest active exporter failure visible until its producer recovers", () => {
  const emit = createExporterHealthEventEmitter(publish);
  emit({ ...route, status: "failure", reason: "emit_failed" });
  emit({ ...route, status: "failure", reason: "export_failed" });
  emit({ ...route, status: "recovered", reason: "export_failed" });
  emit({ ...route, status: "failure", reason: "export_failed" });
  emit({ ...route, status: "recovered", reason: "emit_failed" });
  emit({ ...route, status: "recovered", reason: "export_failed" });

  expect(events.map(({ status, reason }) => ({ status, reason }))).toEqual([
    { status: "failure", reason: "emit_failed" },
    { status: "failure", reason: "export_failed" },
    { status: "recovered", reason: "export_failed" },
  ]);
});

it("records and rethrows a synchronous dependency export failure once", () => {
  const { exporter, exportItems } = createObservedExporter("logs");
  exportItems.mockImplementation(() => {
    throw new TypeError("private serialization details");
  });

  expect(() => exporter.export([], vi.fn())).toThrow("private serialization details");
  expect(() => exporter.export([], vi.fn())).toThrow("private serialization details");
  expect(events).toEqual([
    expect.objectContaining({
      signal: "logs",
      transport: "otlp-http-protobuf",
      status: "failure",
      reason: "export_failed",
      errorCategory: "TypeError",
    }),
  ]);
  expect(JSON.stringify(events)).not.toContain("private serialization details");
});

it("does not misclassify a synchronous consumer callback failure", () => {
  const { exporter, exportItems } = createObservedExporter("metrics");
  exportItems.mockImplementation((_items, callback) => {
    callback({ code: ExportResultCode.SUCCESS });
  });

  expect(() =>
    exporter.export([], () => {
      throw new Error("consumer callback failed");
    }),
  ).toThrow("consumer callback failed");
  expect(events).toEqual([]);
});

it("logs first success, rate-limited outage summaries, and recovery to the gateway logger", () => {
  let now = 1_000;
  let nextResult: ExportResult = { code: ExportResultCode.SUCCESS };
  const exporter = {
    export(_items: unknown, cb: (result: ExportResult) => void) {
      cb(nextResult);
    },
    shutdown: vi.fn(async () => undefined),
  };
  const logger = { info: vi.fn(), warn: vi.fn() };

  observeOtlpExporterHealth(exporter, {
    emitExporterEvent: createExporterHealthEventEmitter(publish),
    signal: "logs",
    logger,
    url: "http://user:secret@otel-collector:4318/v1/logs?api_key=leak",
    now: () => now,
  });

  // First success logs once and strips credentials/query params from the target URL.
  exporter.export([], vi.fn());
  exporter.export([], vi.fn());
  expect(logger.info).toHaveBeenCalledTimes(1);
  expect(logger.info).toHaveBeenCalledWith(
    "diagnostics-otel: logs export to http://otel-collector:4318/v1/logs succeeded",
  );

  // Outage: logs first failure, suppresses bursts, and summarizes after 5m.
  const timeout = Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:4319"), {
    code: "ETIMEDOUT",
  });
  nextResult = { code: ExportResultCode.FAILED, error: timeout };
  exporter.export([], vi.fn());
  exporter.export([], vi.fn());
  exporter.export([], vi.fn());
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    "diagnostics-otel: logs export to http://otel-collector:4318/v1/logs failed: " +
      "code=ETIMEDOUT connect ETIMEDOUT 10.0.0.1:4319. " +
      "Further failures are summarized every 5m until an export succeeds.",
  );

  now += 300_000;
  exporter.export([], vi.fn());
  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(logger.warn).toHaveBeenLastCalledWith(
    "diagnostics-otel: logs export to http://otel-collector:4318/v1/logs still failing: " +
      "3 batch(es) failed in the last 300s, 4 since the first failure " +
      "(last error: code=ETIMEDOUT connect ETIMEDOUT 10.0.0.1:4319)",
  );

  // Recovery logs once with total failed batch count.
  nextResult = { code: ExportResultCode.SUCCESS };
  exporter.export([], vi.fn());
  expect(logger.info).toHaveBeenLastCalledWith(
    "diagnostics-otel: logs export to http://otel-collector:4318/v1/logs recovered after 4 failed batch(es)",
  );
});

it("redacts sensitive values in failure messages and isolates logger errors", () => {
  const exporter = {
    export(_items: unknown, cb: (result: ExportResult) => void) {
      cb({
        code: ExportResultCode.FAILED,
        error: new Error("auth rejected Bearer sk-ant-api03-secretvalue1234567890"),
      });
    },
    shutdown: vi.fn(async () => undefined),
  };
  const logger = {
    info: vi.fn(),
    warn: vi.fn(() => {
      throw new Error("logger sink broken");
    }),
  };

  observeOtlpExporterHealth(exporter, {
    emitExporterEvent: createExporterHealthEventEmitter(publish),
    signal: "traces",
    logger,
    url: "http://127.0.0.1:4319/v1/traces",
  });

  const resultCb = vi.fn();
  expect(() => exporter.export([], resultCb)).not.toThrow();
  expect(resultCb).toHaveBeenCalledOnce();
  expect(logger.warn).toHaveBeenCalledOnce();
  const loggedMessage = String(logger.warn.mock.calls[0]?.[0] ?? "");
  expect(loggedMessage).not.toContain("sk-ant-api03-secretvalue1234567890");
});
