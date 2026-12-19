import { Compile } from "typebox/compile";
import { describe, expect, it } from "vitest";
import {
  ChannelsStatusResultSchema,
  TalkClientToolCallParamsSchema,
  TalkDictationRecoveryResultSchema,
  WebLoginWaitParamsSchema,
} from "./schema/channels.js";
import {
  validateTalkDictationRecoveryParams,
  validateTalkSessionCreateParams,
} from "./validator-registry.js";

describe("WebLoginWaitParamsSchema", () => {
  const validate = Compile(WebLoginWaitParamsSchema);

  it("bounds caller-provided QR data URLs", () => {
    expect(
      validate.Check({
        currentQrDataUrl: "data:image/png;base64,qr",
      }),
    ).toBe(true);

    expect(
      validate.Check({
        currentQrDataUrl: "x".repeat(16_385),
      }),
    ).toBe(false);
    expect(
      validate.Check({
        currentQrDataUrl: "https://example.com/qr.png",
      }),
    ).toBe(false);
  });
});

it("keeps channel sampling intervals integral while accepting fractional metrics", () => {
  const eventLoop = Compile(ChannelsStatusResultSchema.properties.eventLoop);
  for (const intervalMs of [0, 1, 0.5, -1]) {
    expect(
      eventLoop.Check({
        degraded: false,
        reasons: [],
        intervalMs,
        delayP99Ms: 1.25,
        delayMaxMs: 2.5,
        utilization: 0.2,
        cpuCoreRatio: 1.5,
      }),
      `intervalMs=${intervalMs}`,
    ).toBe(intervalMs === 0 || intervalMs === 1);
  }
});

it("accepts bounded Talk work context without requiring it from existing clients", () => {
  const validate = Compile(TalkClientToolCallParamsSchema);
  const request = { sessionKey: "main", callId: "call", name: "openclaw_agent_consult" };
  expect(validate.Check(request)).toBe(true);
  expect(
    validate.Check({ ...request, workContext: { page: "example", detail: { itemId: "item-a" } } }),
  ).toBe(true);
  for (const workContext of [
    null,
    {},
    { page: "" },
    { page: "x".repeat(65) },
    { page: "example", detail: { itemId: "x".repeat(129) } },
    { page: "example", privileged: true },
  ]) {
    expect(validate.Check({ ...request, workContext })).toBe(false);
  }
});

it("validates dictation recovery opt-in and exact lookup", () => {
  const sessionKey = "agent:main:dictation";
  expect(
    validateTalkSessionCreateParams({ mode: "transcription", sessionKey, recoverDraft: true }),
  ).toBe(true);
  expect(
    validateTalkSessionCreateParams({ mode: "transcription", sessionKey, recoverDraft: false }),
  ).toBe(false);
  const lookup = { sessionKey, recordingId: "recording-1" };
  expect(validateTalkDictationRecoveryParams(lookup)).toBe(true);
  for (const invalid of [
    { sessionKey },
    { ...lookup, recordingId: "" },
    { ...lookup, recordingId: " " },
    { ...lookup, recordingId: "x".repeat(129) },
    { ...lookup, acknowledge: [lookup.recordingId] },
    { ...lookup, recoveryScope: "foreign-owner" },
  ]) {
    expect(validateTalkDictationRecoveryParams(invalid)).toBe(false);
  }
  const recovery = Compile(TalkDictationRecoveryResultSchema);
  expect(recovery.Check({ status: "pending" })).toBe(true);
  expect(recovery.Check({ status: "ready", text: "final" })).toBe(true);
  expect(recovery.Check({ status: "unavailable" })).toBe(true);
  expect(recovery.Check({ status: "pending", text: "partial" })).toBe(false);
  expect(recovery.Check({ status: "ready" })).toBe(false);
});
