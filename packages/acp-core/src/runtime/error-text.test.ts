import { describe, expect, it } from "vitest";
import { formatAcpRuntimeErrorText, toAcpRuntimeErrorText } from "./error-text.js";
import { AcpRuntimeError } from "./errors.js";

describe("formatAcpRuntimeErrorText", () => {
  it("adds actionable next steps for known ACP runtime error codes", () => {
    const text = formatAcpRuntimeErrorText(
      new AcpRuntimeError("ACP_BACKEND_MISSING", "backend missing"),
    );
    expect(text).toBe(
      "ACP error (ACP_BACKEND_MISSING): backend missing\nnext: Run `/acp doctor`, install/enable the backend plugin, then retry.",
    );
  });

  it("recommends retrying a failed save without recreating the session", () => {
    const text = formatAcpRuntimeErrorText(
      new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Could not save the new ACP conversation.", {
        detailCode: "ACP_METADATA_WRITE_FAILED",
      }),
    );
    expect(text).toContain("Retry when session storage is writable.");
    expect(text).not.toContain("/acp spawn");
  });

  it("surfaces redacted numeric RequestError details in runtime failure text", () => {
    const token = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const requestError = Object.assign(new Error("Internal error"), {
      name: "RequestError",
      code: -32603,
      data: {
        details: `Unknown config option: timeout; token=${token}`,
      },
    });

    const text = toAcpRuntimeErrorText({
      error: requestError,
      fallbackCode: "ACP_TURN_FAILED",
      fallbackMessage: "fallback",
    });

    expect(text).toBe(
      "ACP error (ACP_TURN_FAILED): Internal error: Unknown config option: timeout; token=[REDACTED]\nnext: Retry, or use `/acp cancel` and send the message again.",
    );
  });
});
