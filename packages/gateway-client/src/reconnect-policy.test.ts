import { ConnectErrorDetailCodes } from "@openclaw/gateway-protocol/connect-error-details";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlannedRestartReconnectPolicy } from "./planned-restart-reconnect.js";
import type { GatewayProtocolCloseContext } from "./protocol-client-contract.js";
import { shouldPauseGatewayReconnect } from "./reconnect-policy.js";

function shouldPause(details?: unknown): boolean {
  return shouldPauseGatewayReconnect({
    details,
    protocolMismatchIsTerminal: true,
  });
}

describe("shouldPauseGatewayReconnect", () => {
  it.each([
    ["access-record-inactive", true],
    ["profile-invalidated", true],
    ["grant-revoked", true],
    ["policy-check-failed", true],
    ["unknown-cause", true],
    ["policy-unavailable", false],
    ["plugin-lifetime-retired", false],
    ["policy-set-changed", false],
  ])("uses only the closed access cause %s for retry", (accessCause, pause) => {
    expect(shouldPause({ code: "OPERATOR_ACCESS_DENIED", accessCause, retryable: true })).toBe(
      pause,
    );
  });
  it.each([
    "AUTH_IDENTITY_HEADER_REQUIRED",
    "OPERATOR_ACCESS_DENIED",
    "CONTROL_UI_ORIGIN_NOT_ALLOWED",
    "AUTH_TOKEN_NOT_CONFIGURED",
    "AUTH_PASSWORD_NOT_CONFIGURED",
    "AUTH_DEVICE_TOKEN_STALE",
    "AUTH_DEVICE_TOKEN_LEGACY",
  ])("pauses reconnect for %s", (code) => {
    expect(shouldPause({ code })).toBe(true);
  });

  it("keeps reconnect active when pairing retry hints allow it", () => {
    expect(
      shouldPause({
        code: ConnectErrorDetailCodes.PAIRING_REQUIRED,
        reason: "not-paired",
        recommendedNextStep: "wait_then_retry",
        pauseReconnect: false,
      }),
    ).toBe(false);
  });

  it("leaves token mismatch to the caller's bounded retry policy", () => {
    expect(shouldPause({ code: ConnectErrorDetailCodes.AUTH_TOKEN_MISMATCH })).toBe(false);
  });

  it("keeps the identity-header pause behind a pending device-token retry", () => {
    expect(
      shouldPauseGatewayReconnect({
        details: { code: "AUTH_IDENTITY_HEADER_REQUIRED" },
        deviceTokenRetryPending: true,
      }),
    ).toBe(false);
  });

  it.each([{}, { code: "SOME_FUTURE_CODE" }, { code: "AUTHENTICATED_PROFILE_UNAVAILABLE" }])(
    "keeps reconnect active for recoverable details",
    (details) => {
      expect(shouldPause(details)).toBe(false);
    },
  );
});

function closeContext(
  overrides: Partial<GatewayProtocolCloseContext> = {},
): GatewayProtocolCloseContext {
  return {
    code: 1006,
    reason: "",
    generation: 1,
    helloReceived: false,
    socketOpened: false,
    connectRequestSent: false,
    ...overrides,
  };
}

describe("PlannedRestartReconnectPolicy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("graduates delays across 90s, respects maxMs and retry floors, and expires to ordinary backoff", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const policy = new PlannedRestartReconnectPolicy();
    const resolve = (nowMs: number, overrides: Partial<GatewayProtocolCloseContext> = {}) =>
      policy.resolveReconnectDelayMs({
        context: closeContext(overrides),
        retry: true,
        initialMs: 1_000,
        maxMs: 30_000,
        nowMs,
      });

    policy.noteEvent({
      type: "event",
      event: "shutdown",
      payload: { reason: "restart", restartExpectedMs: 1_500 },
    });
    expect(resolve(0, { code: 1006, helloReceived: true })).toBe(200);
    for (const [nowMs, expected] of [
      [9_800, 200],
      [10_000, 500],
      [34_500, 500],
      [35_000, 1_500],
      [88_500, 1_500],
      [90_000, undefined],
    ] as const) {
      expect(resolve(nowMs)).toBe(expected);
    }

    vi.mocked(Math.random).mockReturnValue(0.5);
    expect(
      policy.resolveReconnectDelayMs({
        context: closeContext({ code: 1012, reason: "service restart", helloReceived: true }),
        retry: true,
        initialMs: 100,
        maxMs: 100,
        nowMs: 100_000,
      }),
    ).toBe(92);
    expect(
      policy.resolveReconnectDelayMs({
        context: closeContext({ code: 1006 }),
        retry: true,
        retryFloorMs: 5_000,
        initialMs: 1_000,
        maxMs: 30_000,
        nowMs: 100_500,
      }),
    ).toBe(5_500);
  });

  it("keeps ordinary backoff for explicit stops, non-restart 1012 handoffs, and local closes", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const policy = new PlannedRestartReconnectPolicy();
    const resolve = (overrides: Partial<GatewayProtocolCloseContext>) =>
      policy.resolveReconnectDelayMs({
        context: closeContext({ helloReceived: true, ...overrides }),
        retry: true,
        initialMs: 1_000,
        maxMs: 30_000,
        nowMs: 1_000,
      });

    policy.noteEvent({ type: "event", event: "shutdown", payload: { reason: "stop" } });
    policy.noteHelloSettled();
    expect(resolve({ code: 1012, reason: "service restart" })).toBeUndefined();

    expect(resolve({ code: 1012, reason: "browser identity route changed" })).toBeUndefined();
    expect(resolve({ code: 1012, reason: "node capabilities changed" })).toBeUndefined();

    policy.noteLocalClose();
    expect(resolve({ code: 1012, reason: "service restart" })).toBeUndefined();
  });
});
