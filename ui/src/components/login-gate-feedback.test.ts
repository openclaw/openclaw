import { describe, expect, it } from "vitest";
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
      nativeAdmission: "pending",
    });

    expect(feedback).toMatchObject({
      kind: "native-admission-pending",
      placement: "status",
      tone: "pending",
    });
    expect(feedback?.title).toContain("OpenClaw app");
    expect(feedback?.summary).toContain("waiting");
  });

  it("shows typed, localized recovery when the user asks for help", () => {
    const feedback = resolveLoginFailureFeedback({
      connected: false,
      lastError: null,
      nativeAdmission: "recovery",
      gatewayUrl: "wss://gateway.example",
      secret: "",
      hasToken: false,
      hasPassword: false,
    });

    expect(feedback).toMatchObject({
      kind: "native-admission-recovery",
      placement: "status",
      tone: "warn",
    });
    expect(feedback?.title).toContain("OpenClaw app");
    expect(feedback?.refreshAction?.label).toBe("Reload page");
  });
});
