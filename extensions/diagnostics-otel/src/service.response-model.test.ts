import {
  emitTrustedDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  waitForDiagnosticEventsDrained,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { expect, test } from "vitest";
import {
  collectTestMetrics,
  installRealOtelSdkTestHarness,
  installTestMeter,
} from "./service.real-sdk.test-support.js";
import { MODEL_CALL_FIXTURE, startOtelService } from "./service.test-helpers.js";

const sdk = installRealOtelSdkTestHarness();
const RESPONSE_MODEL = "z-ai/glm-5.3";
const SECRET_SHAPED_MODEL =
  "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBJKg\n-----END PRIVATE KEY-----";
type ModelEvent = Extract<
  Parameters<typeof emitTrustedDiagnosticEvent>[0],
  { type: "model.call.completed" }
>;
function finishCall(overrides: Partial<ModelEvent> = {}) {
  emitTrustedDiagnosticEvent({
    type: "model.call.completed",
    ...MODEL_CALL_FIXTURE,
    durationMs: 50,
    ...overrides,
  });
}

test("separates client timing and retries on request spans without adding metric labels", async () => {
  const { reader } = installTestMeter();
  await startOtelService({ traces: true, metrics: true, captureModelServerAddress: true });
  const timestamp = Date.now() - 50;
  emitTrustedDiagnosticEventWithPrivateData(
    {
      ...MODEL_CALL_FIXTURE,
      type: "model.call.completed",
      durationMs: 50,
      timeToFirstTokenMs: 20,
      timeToFirstTextDeltaMs: 42,
      generationDurationMs: 30,
      retryEvents: [
        { kind: "backoff", timestamp, delayMs: 5 },
        { kind: "retry", timestamp: timestamp + 5, status: 429 },
      ],
    },
    { modelServerAddress: "inference.example.test" },
  );
  finishCall({ callId: "instant", timeToFirstTokenMs: 0, generationDurationMs: 0 });
  finishCall({ callId: "buffered", timeToFirstTokenUpperBoundMs: 50 });
  await waitForDiagnosticEventsDrained();
  const [streamed, instant, buffered] = sdk.exporter.getFinishedSpans();
  expect(streamed?.attributes).toMatchObject({
    "server.address": "inference.example.test",
    "openclaw.model_call.time_to_first_token_ms": 20,
    "openclaw.model_call.time_to_first_text_delta_ms": 42,
    "openclaw.model_call.generation_duration_ms": 30,
  });
  expect(streamed?.events).toMatchObject([
    { name: "openclaw.model.backoff", attributes: { "openclaw.backoff.delay_ms": 5 } },
    { name: "openclaw.model.retry", attributes: { "http.response.status_code": 429 } },
  ]);
  expect(instant?.attributes).toMatchObject({
    "openclaw.model_call.time_to_first_token_ms": 0,
    "openclaw.model_call.generation_duration_ms": 0,
  });
  expect(buffered?.attributes["openclaw.model_call.time_to_first_token_upper_bound_ms"]).toBe(50);
  expect(buffered?.attributes["openclaw.model_call.time_to_first_token_ms"]).toBeUndefined();
  expect(buffered?.attributes["openclaw.model_call.time_to_first_text_delta_ms"]).toBeUndefined();
  expect(buffered?.attributes["openclaw.model_call.generation_duration_ms"]).toBeUndefined();
  for (const metric of await collectTestMetrics(reader)) {
    for (const { attributes } of metric.dataPoints) {
      expect(attributes).not.toHaveProperty("server.address");
    }
  }
});

test.each([false, true])(
  "does not export private endpoints without opt-in (captureContent=%s)",
  async (captureContent) => {
    await startOtelService({ traces: true, captureContent });
    emitTrustedDiagnosticEventWithPrivateData(
      { ...MODEL_CALL_FIXTURE, type: "model.call.completed", durationMs: 5 },
      { modelServerAddress: "inference.example.test" },
    );
    await waitForDiagnosticEventsDrained();
    const [span] = sdk.exporter.getFinishedSpans();
    expect(span?.name).toBe("openclaw.model.call");
    expect(span?.attributes["server.address"]).toBeUndefined();
  },
);

test("exports the provider-reported response model on model.call spans only", async () => {
  const { reader } = installTestMeter();
  await startOtelService({ traces: true, metrics: true });
  emitTrustedDiagnosticEvent({ type: "model.call.started", ...MODEL_CALL_FIXTURE });
  finishCall({ responseModel: RESPONSE_MODEL });
  emitTrustedDiagnosticEvent({
    type: "model.call.error",
    ...MODEL_CALL_FIXTURE,
    durationMs: 60,
    callId: "call-routed-error",
    errorCategory: "TimeoutError",
    responseModel: RESPONSE_MODEL,
  });
  finishCall({ callId: "call-unrouted" });
  finishCall({
    callId: "call-secret-shaped",
    model: SECRET_SHAPED_MODEL,
    responseModel: SECRET_SHAPED_MODEL,
  });
  finishCall({ callId: "call-turn", observationUnit: "turn", responseModel: RESPONSE_MODEL });
  finishCall({ callId: "call-blank", responseModel: "  " });
  emitTrustedDiagnosticEvent({
    type: "model.usage",
    provider: "openai",
    model: "gpt-5.4",
    channel: "test",
    usage: { input: 3, output: 2, total: 5 },
  });
  await waitForDiagnosticEventsDrained();

  const spansNamed = (name: string) =>
    sdk.exporter.getFinishedSpans().filter((span) => span.name === name);
  const calls = spansNamed("openclaw.model.call");
  expect(calls).toHaveLength(6);
  for (const span of calls.slice(0, 2)) {
    expect(span.attributes).toMatchObject({
      "gen_ai.system": "openai",
      "gen_ai.request.model": "gpt-5.4",
      "gen_ai.response.model": RESPONSE_MODEL,
    });
  }
  expect(calls[2]?.attributes).toMatchObject({ "gen_ai.request.model": "gpt-5.4" });
  for (const index of [2, 4, 5]) {
    expect(calls[index]?.attributes).not.toHaveProperty("gen_ai.response.model");
  }
  const redactedRequest = calls[3]?.attributes["gen_ai.request.model"];
  expect(String(redactedRequest)).toContain("…redacted…");
  expect(String(redactedRequest)).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBJKg");
  expect(calls[3]?.attributes["gen_ai.response.model"]).toBe(redactedRequest);

  const usage = spansNamed("openclaw.model.usage");
  expect(usage).toHaveLength(1);
  expect(usage[0]?.attributes).toMatchObject({ "gen_ai.request.model": "gpt-5.4" });
  expect(usage[0]?.attributes).not.toHaveProperty("gen_ai.response.model");

  const metrics = await collectTestMetrics(reader);
  expect(metrics.some((metric) => metric.dataPoints.length > 0)).toBe(true);
  for (const metric of metrics) {
    for (const { attributes } of metric.dataPoints) {
      expect(attributes).not.toHaveProperty("gen_ai.response.model");
    }
  }
});
