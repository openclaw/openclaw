import { describe, expect, it } from "vitest";
import { NATIVE_ADMISSION_TIMEOUT_CODE } from "../app/native-admission.ts";
import { resolveLoginFailureFeedback } from "./login-gate-feedback.ts";

describe("native admission login feedback", () => {
  it("shows a pending recovery state while native admission waits", () => {
    const feedback = resolveLoginFailureFeedback({
      connected: false,
      lastError: null,
      gatewayUrl: "wss://gateway.example",
      secret: "",
      hasToken: false,
      hasPassword: false,
      nativeAdmissionPending: true,
    });

    expect(feedback).toMatchObject({
      kind: "native-admission-pending",
      placement: "status",
      tone: "pending",
    });
    expect(feedback?.title).toContain("OpenClaw app");
    expect(feedback?.summary).toContain("waiting");
  });

  it("shows typed, localized recovery when native admission times out", () => {
    const feedback = resolveLoginFailureFeedback({
      connected: false,
      lastError: "Native app connection timed out.",
      lastErrorCode: NATIVE_ADMISSION_TIMEOUT_CODE,
      gatewayUrl: "wss://gateway.example",
      secret: "",
      hasToken: false,
      hasPassword: false,
    });

    expect(feedback).toMatchObject({
      kind: "native-admission-timeout",
      placement: "status",
      tone: "warn",
    });
    expect(feedback?.title).toContain("OpenClaw app");
    expect(feedback?.refreshAction?.label).toBe("Reload page");
  });
});
