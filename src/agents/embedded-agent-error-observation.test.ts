import { APIConnectionError, APIConnectionTimeoutError } from "openai";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as loggingConfigModule from "../logging/config.js";
import {
  readProviderRunFailurePresentation,
  renderProviderErrorWithoutDetails,
} from "../shared/provider-run-failure-presentation.js";
import { readRunFailureCause } from "../shared/run-failure-notice.js";
import { sanitizeForConsole } from "./console-sanitize.js";
import {
  buildApiErrorObservationFields,
  buildTextObservationFields,
} from "./embedded-agent-error-observation.js";
import { resolveAuthProfileFailureReason } from "./embedded-agent-runner/run/auth-profile-failure-policy.js";
import { classifyFailoverSignal } from "./failover/classify.js";
import { shouldRetryFailoverSignal } from "./failover/retry-evidence.js";

const OBSERVATION_BEARER_TOKEN = "sk-redact-test-token";
const OBSERVATION_COOKIE_VALUE = "session-cookie-token";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildApiErrorObservationFields", () => {
  it.each([
    [
      new Error("acpx exited with code 1"),
      "ACP_TURN_FAILED",
      "connection",
      "Couldn't connect to the AI service.",
    ],
    [
      new Error("ACP turn ended without a terminal done event."),
      "ACP_TURN_FAILED",
      "connection",
      "Couldn't connect to the AI service.",
    ],
    [new APIConnectionError({}), undefined, "connection", "Couldn't connect to the AI service."],
    [new APIConnectionError({}), "EAI_AGAIN", "dns", "Couldn't connect to the AI service."],
    [new APIConnectionError({}), "ECONNRESET", "connection", "Couldn't connect to the AI service."],
    [new APIConnectionTimeoutError(), undefined, "timeout", "The request took too long."],
    [new APIConnectionError({}), "ETIMEDOUT", "timeout", "The request took too long."],
    [new Error("408 Connection error."), undefined, "timeout", "The request took too long."],
    [new Error("504 Connection error."), undefined, "timeout", "The request took too long."],
  ] as const)(
    "preserves factual transport kind %s / %s without changing retry policy",
    (error, code, kind, title) => {
      const signal = { message: error.message, code };
      const observed = buildApiErrorObservationFields(error.message, { code });
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toEqual({ kind: "reason", reason: "timeout" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
      expect(
        resolveAuthProfileFailureReason({
          failoverReason: classification?.kind === "reason" ? classification.reason : null,
          providerStarted: true,
        }),
      ).toBe("timeout");
      expect(observed.providerRuntimeFailureKind).toBe(kind);
      const facts = { provider: "fixture", failoverReason: "timeout", ...observed };
      expect(renderProviderErrorWithoutDetails(error.message, facts)).toContain(title);
      expect(readProviderRunFailurePresentation(facts)).toMatchObject({
        title,
        recoveries: ["retry"],
      });
      expect(readProviderRunFailurePresentation(readRunFailureCause(facts))).toMatchObject({
        title,
        recoveries: ["retry"],
      });
    },
  );
  it("redacts request ids and exposes stable hashes instead of raw payloads", () => {
    const observed = buildApiErrorObservationFields(
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_overload"}',
    );

    expect(observed.rawErrorPreview).toContain('"request_id":"sha256:');
    expect(observed.rawErrorHash?.startsWith("sha256:")).toBe(true);
    expect(observed.rawErrorFingerprint?.startsWith("sha256:")).toBe(true);
    expect(observed.providerRuntimeFailureKind).toBe("timeout");
    expect(observed.providerErrorType).toBe("overloaded_error");
    expect(observed.providerErrorMessagePreview).toBe("Overloaded");
    expect(observed.requestIdHash?.startsWith("sha256:")).toBe(true);
    expect(observed.rawErrorPreview).not.toContain("req_overload");
  });

  it("forces token redaction for observation previews", () => {
    const observed = buildApiErrorObservationFields(
      `Authorization: Bearer ${OBSERVATION_BEARER_TOKEN}`,
    );

    expect(observed.rawErrorPreview).not.toContain(OBSERVATION_BEARER_TOKEN);
    expect(observed.rawErrorHash).toMatch(/^sha256:/);
  });

  it("redacts observation-only header and cookie formats", () => {
    const observed = buildApiErrorObservationFields(
      `x-api-key: ${OBSERVATION_BEARER_TOKEN} Cookie: session=${OBSERVATION_COOKIE_VALUE}`,
    );

    expect(observed.rawErrorPreview).not.toContain(OBSERVATION_COOKIE_VALUE);
    expect(observed.rawErrorPreview).toContain("x-api-key: ***");
    expect(observed.rawErrorPreview).toContain("Cookie: session=");
  });

  it("masks a bare pass: credential in the provider message preview", () => {
    const observed = buildApiErrorObservationFields(
      JSON.stringify({
        error: { type: "invalid_request", message: "pass: opaque-pass-secret-1234567890 rejected" },
      }),
    );
    expect(observed.providerErrorMessagePreview).toBe("pass: opaque…7890 rejected");
  });

  it("redacts structured provider codes and types as well as message previews", () => {
    const observed = buildApiErrorObservationFields(
      JSON.stringify({
        error: { type: `x-api-key: ${OBSERVATION_BEARER_TOKEN}`, message: "Request failed" },
      }),
      { code: `x-api-key: ${OBSERVATION_BEARER_TOKEN}` },
    );
    expect(observed.providerErrorCode).toBe("x-api-key: ***");
    expect(observed.providerErrorType).toBe("x-api-key: ***");
  });

  it("does not let cookie redaction consume unrelated fields on the same line", () => {
    const observed = buildApiErrorObservationFields(
      `Cookie: session=${OBSERVATION_COOKIE_VALUE} status=503 request_id=req_cookie`,
    );

    expect(observed.rawErrorPreview).toContain("Cookie: session=");
    expect(observed.rawErrorPreview).toContain("status=503");
    expect(observed.rawErrorPreview).toContain("request_id=sha256:");
  });

  it("builds sanitized generic text observation fields", () => {
    const observed = buildTextObservationFields(
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_prev"}',
    );

    expect(observed.textPreview).toContain('"request_id":"sha256:');
    expect(observed.textHash?.startsWith("sha256:")).toBe(true);
    expect(observed.textFingerprint?.startsWith("sha256:")).toBe(true);
    expect(observed.providerRuntimeFailureKind).toBe("timeout");
    expect(observed.providerErrorType).toBe("overloaded_error");
    expect(observed.providerErrorMessagePreview).toBe("Overloaded");
    expect(observed.requestIdHash?.startsWith("sha256:")).toBe(true);
    expect(observed.textPreview).not.toContain("req_prev");
  });

  it("redacts request ids in formatted plain-text errors", () => {
    const observed = buildApiErrorObservationFields(
      "LLM error overloaded_error: Overloaded (request_id: req_plaintext_123)",
    );

    expect(observed.rawErrorPreview).toContain("request_id: sha256:");
    expect(observed.rawErrorFingerprint?.startsWith("sha256:")).toBe(true);
    expect(observed.requestIdHash?.startsWith("sha256:")).toBe(true);
    expect(observed.rawErrorPreview).not.toContain("req_plaintext_123");
  });

  it("keeps fingerprints stable across request ids for equivalent errors", () => {
    const first = buildApiErrorObservationFields(
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_001"}',
    );
    const second = buildApiErrorObservationFields(
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_002"}',
    );

    expect(first.rawErrorFingerprint).toBe(second.rawErrorFingerprint);
    expect(first.rawErrorHash).not.toBe(second.rawErrorHash);
  });

  it("truncates oversized raw and provider previews", () => {
    const longMessage = `${"X".repeat(199)}🚀tail`;
    const observed = buildApiErrorObservationFields(
      `{"type":"error","error":{"type":"server_error","message":"${longMessage}"},"request_id":"req_long"}`,
    );

    expect(observed.rawErrorPreview).toBeTypeOf("string");
    expect(observed.providerErrorMessagePreview).toBe(`${"X".repeat(199)}…`);
    expect(observed.rawErrorPreview?.length).toBeLessThanOrEqual(401);
  });

  it("caps oversized raw inputs before hashing and fingerprinting", () => {
    const oversized = `${"X".repeat(63_999)}🚀tail`;
    const bounded = "X".repeat(63_999);

    const observed = buildApiErrorObservationFields(oversized);
    const boundedObserved = buildApiErrorObservationFields(bounded);
    expect(observed.rawErrorHash).toBe(boundedObserved.rawErrorHash);
    expect(observed.rawErrorFingerprint).toBe(boundedObserved.rawErrorFingerprint);
  });

  it("keeps fingerprint message bounds on a UTF-16 boundary", () => {
    const prefix = "X".repeat(7_999);
    const observed = buildApiErrorObservationFields(
      JSON.stringify({
        type: "error",
        error: { type: "server_error", message: `${prefix}🚀tail` },
      }),
    );
    const boundedObserved = buildApiErrorObservationFields(
      JSON.stringify({ type: "error", error: { type: "server_error", message: prefix } }),
    );

    expect(observed.rawErrorFingerprint).toBe(boundedObserved.rawErrorFingerprint);
  });

  it("returns empty observation fields for empty input", () => {
    expect(buildApiErrorObservationFields(undefined)).toStrictEqual({});
    expect(buildApiErrorObservationFields("")).toStrictEqual({});
    expect(buildApiErrorObservationFields("   ")).toStrictEqual({});
  });

  it("re-reads configured redact patterns on each call", () => {
    const readLoggingConfig = vi.spyOn(loggingConfigModule, "readLoggingConfig");
    readLoggingConfig.mockReturnValueOnce(undefined);
    readLoggingConfig.mockReturnValueOnce({
      redactPatterns: [String.raw`\bcustom-secret-[A-Za-z0-9]+\b`],
    });

    const first = buildApiErrorObservationFields("custom-secret-abc123");
    const second = buildApiErrorObservationFields("custom-secret-abc123");

    expect(first.rawErrorPreview).toContain("custom-secret-abc123");
    expect(second.rawErrorPreview).not.toContain("custom-secret-abc123");
    expect(second.rawErrorPreview).toContain("custom");
  });

  it("fails closed when observation sanitization throws", () => {
    vi.spyOn(loggingConfigModule, "readLoggingConfig").mockImplementation(() => {
      throw new Error("boom");
    });

    expect(buildApiErrorObservationFields("request_id=req_123")).toStrictEqual({});
    expect(buildTextObservationFields("request_id=req_123")).toEqual({
      textPreview: undefined,
      textHash: undefined,
      textFingerprint: undefined,
      httpCode: undefined,
      providerRuntimeFailureKind: undefined,
      providerErrorType: undefined,
      providerErrorMessagePreview: undefined,
      requestIdHash: undefined,
    });
  });

  it("ignores non-string configured redact patterns", () => {
    vi.spyOn(loggingConfigModule, "readLoggingConfig").mockReturnValue({
      redactPatterns: [
        123 as never,
        { bad: true } as never,
        String.raw`\bcustom-secret-[A-Za-z0-9]+\b`,
      ],
    });

    const observed = buildApiErrorObservationFields("custom-secret-abc123");

    expect(observed.rawErrorPreview).not.toContain("custom-secret-abc123");
    expect(observed.rawErrorPreview).toContain("custom");
  });

  it("keeps provider-less missing-scope auth payloads out of the codex-specific scope lane", () => {
    const observed = buildApiErrorObservationFields(
      '401 {"type":"error","error":{"type":"permission_error","message":"Missing scopes: api.responses.write"}}',
    );

    expect(observed.httpCode).toBe("401");
    expect(observed.providerRuntimeFailureKind).toBe("unclassified");
  });
});

describe("sanitizeForConsole", () => {
  it("strips control characters from console-facing values", () => {
    expect(sanitizeForConsole("run-1\nprovider\tmodel\rtest")).toBe("run-1 provider model test");
  });
});
