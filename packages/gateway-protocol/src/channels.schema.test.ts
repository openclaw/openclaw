// Gateway Protocol tests cover channels.schema behavior.
import { Compile } from "typebox/compile";
import { describe, expect, it } from "vitest";
import {
  ChannelsStatusResultSchema,
  TalkDictationRecoveryResultSchema,
  WebLoginWaitParamsSchema,
} from "./schema/channels.js";
import {
  validateTalkDictationRecoveryParams,
  validateTalkSessionCreateParams,
} from "./validator-registry.js";

/**
 * Channel schema regressions for browser login and status diagnostics.
 * These payloads are consumed by dashboard/operator UI, so QR payload bounds
 * and event-loop diagnostic shape are part of the public gateway contract.
 */

describe("WebLoginWaitParamsSchema", () => {
  /** Compiled validator reused across QR bounds cases. */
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

it("validates dictation recovery opt-in and acknowledgement bounds", () => {
  const sessionKey = "agent:main:dictation";
  expect(
    validateTalkSessionCreateParams({ mode: "transcription", sessionKey, recoverDraft: true }),
  ).toBe(true);
  expect(
    validateTalkSessionCreateParams({ mode: "transcription", sessionKey, recoverDraft: false }),
  ).toBe(false);
  expect(validateTalkDictationRecoveryParams({ sessionKey })).toBe(true);
  expect(validateTalkDictationRecoveryParams({ sessionKey, acknowledge: ["recording-1"] })).toBe(
    true,
  );
  for (const acknowledge of [[""], [" "], ["x".repeat(129)], Array(65).fill("recording-1")]) {
    expect(validateTalkDictationRecoveryParams({ sessionKey, acknowledge })).toBe(false);
  }
  expect(validateTalkDictationRecoveryParams({ sessionKey, recoveryScope: "foreign-owner" })).toBe(
    false,
  );
  const recovery = Compile(TalkDictationRecoveryResultSchema);
  expect(
    recovery.Check({
      recordings: [
        { recordingId: "one", status: "pending" },
        { recordingId: "two", status: "ready", text: "final" },
      ],
    }),
  ).toBe(true);
  expect(
    recovery.Check({ recordings: [{ recordingId: "one", status: "pending", text: "partial" }] }),
  ).toBe(false);
  expect(recovery.Check({ recordings: [{ recordingId: "two", status: "ready" }] })).toBe(false);
});
