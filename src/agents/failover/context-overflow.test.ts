import { matchesContextOverflowMessage } from "@openclaw/ai/internal/shared";
import { describe, expect, it } from "vitest";
import { buildAssistantFailoverSignal } from "../embedded-agent-helpers/assistant-message-failures.js";
import { buildEmbeddedRunnerAssistant } from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import {
  classifyFailoverReason,
  classifyFailoverSignal,
  isLikelyContextOverflowError,
  isProviderRequestSizeCeilingError,
} from "./classify.js";
import { isContextOverflowError } from "./context-overflow.js";

const GROQ_OVERSIZED_REQUEST_413 =
  "413 Request too large for model `openai/gpt-oss-120b` in organization `org_x` " +
  "service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 8098, " +
  "please reduce your message size and try again.";
const OMLX_PREFILL_MEMORY_MESSAGES = [
  "oMLX memory guard aborted this request mid-prefill: ... process memory limit exceeded ...",
  "400 oMLX prefill memory guard rejected this prompt ...",
] as const;
describe("isProviderRequestSizeCeilingError", () => {
  it("does not read an RPM pair when TPM is only mentioned elsewhere", () => {
    expect(
      isProviderRequestSizeCeilingError(
        "429 Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` on " +
          "requests per minute (RPM): Limit 30, Used 30, Requested 100, please try again in 2s. " +
          "See the tokens per minute (TPM) guidance for details.",
      ),
    ).toBe(false);
  });

  it("reads the token pair when a request count is stated first", () => {
    expect(
      isProviderRequestSizeCeilingError(
        "429 Rate limit reached on requests per minute (RPM): Limit 30, Requested 1. " +
          "Also on tokens per minute (TPM): Limit 8000, Requested 8098.",
      ),
    ).toBe(true);
  });

  it.each([["no message", undefined]])("returns false for %s", (_name, message) => {
    expect(isProviderRequestSizeCeilingError(message)).toBe(false);
  });
});

describe("provider request-size ceilings worded as TPM limits", () => {
  it("treats a request larger than the whole token limit as overflow", () => {
    expect(isContextOverflowError(GROQ_OVERSIZED_REQUEST_413)).toBe(true);
    expect(isLikelyContextOverflowError(GROQ_OVERSIZED_REQUEST_413)).toBe(true);
    expect(classifyFailoverReason(GROQ_OVERSIZED_REQUEST_413)).toBe("context_overflow");
  });

  it.each([["states neither size", "413 request too large: 203557 tokens per minute (TPM)"]])(
    "keeps a TPM refusal that %s a rate limit",
    (_name, message) => {
      expect(isContextOverflowError(message)).toBe(false);
      expect(isLikelyContextOverflowError(message)).toBe(false);
      expect(classifyFailoverReason(message)).toBe("rate_limit");
    },
  );
});

describe("oMLX prefill memory pressure", () => {
  it.each(OMLX_PREFILL_MEMORY_MESSAGES)(
    "classifies the provider memory-guard message as recoverable context overflow: %s",
    (message) => {
      expect(isContextOverflowError(message)).toBe(true);
      expect(isLikelyContextOverflowError(message)).toBe(true);
      expect(classifyFailoverReason(message)).toBe("context_overflow");
    },
  );

  it.each([200, 400])("recognizes oMLX prefill rejection at HTTP %s", (status) => {
    expect(
      classifyFailoverSignal(
        { status, message: OMLX_PREFILL_MEMORY_MESSAGES[0] },
        { providerPlugin: null },
      ),
    ).toEqual({ kind: "context_overflow" });
  });

  it("does not let a quoted prefill error override an HTTP 500", () => {
    expect(isContextOverflowError(`500 ${OMLX_PREFILL_MEMORY_MESSAGES[0]}`)).toBe(false);
    expect(
      classifyFailoverSignal(
        {
          status: 500,
          message: "Internal server error",
          details: [OMLX_PREFILL_MEMORY_MESSAGES[0]],
        },
        { providerPlugin: null },
      ),
    ).toEqual({ kind: "reason", reason: "server_error" });
  });

  it("does not classify generic memory failures as context overflow", () => {
    expect(isContextOverflowError("process ran out of memory while loading model weights")).toBe(
      false,
    );
    expect(isContextOverflowError("oMLX memory guard rejected model loading before decode")).toBe(
      false,
    );
    expect(isContextOverflowError("context length exceeded")).toBe(true);
  });
});

describe("HTTP 413 request bodies without token wording (#194854)", () => {
  const STRUCTURED_413 =
    '413 {"error":{"type":"invalid_request_error","message":"Request entity too large"}}';
  const NGINX_413 =
    "413 <html>\r\n<head><title>413 Request Entity Too Large</title></head>\r\n<body>\r\n" +
    "<center><h1>413 Request Entity Too Large</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>";

  it.each([
    ["plain text", "413 request entity too large"],
    ["nginx HTML", NGINX_413],
    ["serverless gateway", "413 Request Entity Too Large: FUNCTION_PAYLOAD_TOO_LARGE"],
    ["structured JSON", STRUCTURED_413],
    [
      "maximum size in bytes",
      "413 Request too large: request exceeds the maximum size of 1048576 bytes",
    ],
  ])("does not treat a %s body-size rejection as context overflow", (_label, message) => {
    expect(isContextOverflowError(message)).toBe(false);
    expect(isLikelyContextOverflowError(message)).toBe(false);
    expect(classifyFailoverReason(message)).toBeNull();
    expect(matchesContextOverflowMessage(message, "request-body-too-large")).toBe(true);
  });

  it("does not let the generic invalid_request_error type turn a body-size 413 into format", () => {
    expect(
      classifyFailoverSignal(
        { status: 413, errorType: "invalid_request_error", message: STRUCTURED_413 },
        { providerPlugin: null },
      ),
    ).toBeNull();
  });

  it("keeps a projected assistant 413 with a JSON error body out of format", () => {
    const assistant = buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorMessage: STRUCTURED_413,
      errorType: "invalid_request_error",
      errorBody: STRUCTURED_413.slice("413 ".length),
    });
    expect(
      classifyFailoverSignal(buildAssistantFailoverSignal(assistant), { providerPlugin: null }),
    ).toBeNull();
  });

  it.each([
    { message: "413 Unsupported image input: image too large" },
    { message: "413 Request entity too large", code: "unknown_parameter" },
    { message: "413 Request entity too large", details: ["Unsupported image input"] },
    {
      message: "HTTP 413 Request entity too large",
      details: ["Unsupported parameter 'input[0].content[0].image_url'"],
    },
    {
      message: "413 Request entity too large",
      details: ["Unknown parameter: 'input[0].content[0].image_url'"],
    },
  ])("preserves a specific format rejection on a size-related 413: %o", (signal) => {
    expect(
      classifyFailoverSignal(
        { ...signal, status: 413, errorType: "invalid_request_error" },
        { providerPlugin: null },
      ),
    ).toMatchObject({ kind: "reason", reason: "format" });
  });

  it.each([
    ["rejected argument", "Unrecognized request argument supplied: logprobs"],
    ["extra input", "logprobs: Extra inputs are not permitted"],
  ])("keeps a size-related 413 terminal: %s", (_name, detail) => {
    expect(
      classifyFailoverSignal(
        { status: 413, message: "413 Request entity too large", details: [detail] },
        { providerPlugin: null },
      ),
    ).toMatchObject({ kind: "reason", reason: "format" });
  });

  it("ignores a generic invalid request type found only in the body of a size-related 413", () => {
    expect(
      classifyFailoverSignal(
        {
          status: 413,
          message: "413 Request entity too large",
          details: [STRUCTURED_413.slice(4)],
        },
        { providerPlugin: null },
      ),
    ).toBeNull();
  });

  it("keeps a format code carried only by the assistant error body", () => {
    const assistant = buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorMessage: "413 Request entity too large",
      errorBody: JSON.stringify({
        error: { type: "invalid_request_error", code: "unknown_parameter" },
      }),
    });
    expect(
      classifyFailoverSignal(buildAssistantFailoverSignal(assistant), { providerPlugin: null }),
    ).toMatchObject({ kind: "reason", reason: "format" });
  });

  it("uses a structured 413 status when the message only names the byte limit", () => {
    const message = "Request exceeds the maximum size of 1048576 bytes";
    expect(
      classifyFailoverSignal(
        { status: 413, message, errorType: "invalid_request_error" },
        { providerPlugin: null },
      ),
    ).toBeNull();
    expect(
      classifyFailoverSignal(
        { status: 400, message, errorType: "invalid_request_error" },
        { providerPlugin: null },
      ),
    ).toMatchObject({ kind: "reason", reason: "format" });
  });

  it("does not read a 413 out of an unrelated number", () => {
    expect(
      matchesContextOverflowMessage("400: image width 4130 is too large", "request-body-too-large"),
    ).toBe(false);
  });

  it.each([
    ["Groq request ceiling", GROQ_OVERSIZED_REQUEST_413, "context_overflow"],
    ["Groq TPM rate limit", "413 request too large: 203557 tokens per minute (TPM)", "rate_limit"],
    [
      "abbreviated TPM ceiling",
      "413 Request too large on TPM: Limit 8000, Requested 8098",
      "context_overflow",
    ],
    [
      "context-window code",
      '413 {"error":{"code":"context_window_exceeded","message":"Request too large"}}',
      "context_overflow",
    ],
    [
      "Anthropic request_too_large",
      '413 {"error":{"type":"request_too_large","message":"Request entity too large"}}',
      "context_overflow",
    ],
  ])("keeps the %s class", (_label, message, reason) => {
    expect(classifyFailoverReason(message)).toBe(reason);
    expect(matchesContextOverflowMessage(message, "request-body-too-large")).toBe(false);
  });
});
