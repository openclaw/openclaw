import { describe, expect, it } from "vitest";
import type { AssistantHistoryMessage } from "../../llm/types.js";
import { isRetryableAssistantError } from "../../llm/utils/retry.js";
import { classifyAssistantFailoverReason } from "../embedded-agent-helpers/assistant-message-failures.js";
import { classifyFailoverSignal } from "./classify.js";
import { shouldRetryFailoverSignal } from "./retry-evidence.js";

// ChatGPT's Responses backend answered HTTP 401 while its own auth dependency was overloaded,
// stating the upstream 503 and concurrency error in the body. Recorded from a production cron run.
const embeddedOverload = {
  provider: "openai",
  status: 401,
  code: "authentication_error",
  message: '401: authentication failed (status=503): {"error":"Too many concurrent requests"}',
};

describe("401 responses that embed a transient upstream status", () => {
  it("classifies an embedded 503 concurrency rejection as a rate limit, not auth", () => {
    expect(classifyFailoverSignal(embeddedOverload)).toEqual({
      kind: "reason",
      reason: "rate_limit",
    });
  });

  it("classifies an embedded 503 service-unavailable body as overloaded", () => {
    expect(
      classifyFailoverSignal({
        ...embeddedOverload,
        message: "401: authentication failed (status=503): service unavailable",
      }),
    ).toEqual({ kind: "reason", reason: "overloaded" });
  });

  it("keeps billing ahead of an embedded upstream status", () => {
    expect(
      classifyFailoverSignal({
        ...embeddedOverload,
        message: '401: authentication failed (status=503): {"error":"insufficient credits"}',
      }),
    ).toEqual({ kind: "reason", reason: "billing" });
  });

  it("keeps ordinary 401 sign-in failures as auth", () => {
    for (const message of [
      "401: authentication failed",
      '401: {"error":{"type":"authentication_error","message":"Invalid token"}}',
      "401: authentication failed (status=401): token expired",
      "401 Unauthorized: too many requests from this key were rejected because it is invalid",
    ]) {
      expect(classifyFailoverSignal({ ...embeddedOverload, message })).toEqual({
        kind: "reason",
        reason: "auth",
      });
    }
  });

  it("lets the embedded runner retry the recorded ChatGPT turn instead of failing it as sign-in", () => {
    const failed = {
      role: "assistant",
      stopReason: "error",
      provider: "openai",
      errorMessage: embeddedOverload.message,
      errorCode: "authentication_error",
      errorType: "authentication_error",
    } as unknown as AssistantHistoryMessage;
    expect(classifyAssistantFailoverReason(failed)).toBe("rate_limit");
    expect(
      shouldRetryFailoverSignal({
        classification: { kind: "reason", reason: "rate_limit" },
        signal: embeddedOverload,
      }),
    ).toBe(true);
    expect(isRetryableAssistantError(failed)).toBe(true);
  });
});
