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
    url: "http://user:secret@otel-collector:4318/private-route/v1/logs?api_key=leak",
    now: () => now,
  });

  exporter.export([], vi.fn());
  exporter.export([], vi.fn());
  expect(logger.info).toHaveBeenCalledTimes(1);
  expect(logger.info).toHaveBeenCalledWith(
    "diagnostics-otel: OTLP logs export to http://otel-collector:4318 succeeded",
  );

  const readCode = vi.fn(() => "ETIMEDOUT");
  const timeout = Object.defineProperty(new Error("connect failed at /private-route"), "code", {
    get: readCode,
  });
  nextResult = { code: ExportResultCode.FAILED, error: timeout };
  exporter.export([], vi.fn());
  exporter.export([], vi.fn());
  exporter.export([], vi.fn());
  expect(readCode).toHaveBeenCalledOnce();
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    "diagnostics-otel: OTLP logs export to http://otel-collector:4318 failed: " +
      "code=ETIMEDOUT. " +
      "Further failures are summarized every 5m until an export succeeds.",
  );

  now += 300_000;
  exporter.export([], vi.fn());
  expect(readCode).toHaveBeenCalledTimes(2);
  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(logger.warn).toHaveBeenLastCalledWith(
    "diagnostics-otel: OTLP logs export to http://otel-collector:4318 still failing: " +
      "3 batch(es) failed in the last 300s, 4 since the first failure " +
      "(last error: code=ETIMEDOUT)",
  );

  nextResult = { code: ExportResultCode.SUCCESS };
  exporter.export([], vi.fn());
  expect(logger.info).toHaveBeenLastCalledWith(
    "diagnostics-otel: OTLP logs export to http://otel-collector:4318 recovered after 4 failed batch(es)",
  );
});

it("keeps success and failure suppression when the logger throws", () => {
  let now = 0;
  let nextResult: ExportResult = { code: ExportResultCode.SUCCESS };
  const exporter = {
    export(_items: unknown, cb: (result: ExportResult) => void) {
      cb(nextResult);
    },
    shutdown: vi.fn(async () => undefined),
  };
  const brokenSink = () => {
    throw new Error("logger sink broken");
  };
  const logger = { info: vi.fn(brokenSink), warn: vi.fn(brokenSink) };
  const readCode = vi.fn(() => "ETIMEDOUT");
  const error = Object.defineProperty(new Error("collector unavailable"), "code", {
    get: readCode,
  });
  observeOtlpExporterHealth(exporter, {
    emitExporterEvent: createExporterHealthEventEmitter(publish),
    signal: "logs",
    logger,
    now: () => now,
  });
  const resultCb = vi.fn();
  exporter.export([], resultCb);
  exporter.export([], resultCb);
  expect(logger.info).toHaveBeenCalledOnce();

  nextResult = { code: ExportResultCode.FAILED, error };
  exporter.export([], resultCb);
  exporter.export([], resultCb);
  now += 300_000;
  exporter.export([], resultCb);
  exporter.export([], resultCb);
  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(readCode).toHaveBeenCalledTimes(2);

  nextResult = { code: ExportResultCode.SUCCESS };
  exporter.export([], resultCb);
  exporter.export([], resultCb);
  expect(logger.info).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenLastCalledWith(
    "diagnostics-otel: OTLP logs export to the default OTLP endpoint recovered after 4 failed batch(es)",
  );
  expect(resultCb).toHaveBeenCalledTimes(8);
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
  expect(logger.warn).toHaveBeenCalledWith(expect.not.stringContaining("secretvalue"));
});
