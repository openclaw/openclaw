import { expect, it, vi } from "vitest";

// mock-isolation: Test the core classification corpus without loading or consulting provider plugins.
vi.mock("../../plugins/provider-failover.js", () => ({
  classifyProviderFailoverSignalWithPlugin: () => null,
}));

import { classifyFailoverSignal, isBillingErrorMessage } from "./classify.js";
import { failoverClassificationCorpus } from "./failover-classification.corpus.cases.test-support.js";
import { classifyProviderRequestFacets } from "./request-error-facets.js";
import { resolveReplyFailoverFacts } from "./request-error-facts.js";
import type { FailoverSignal } from "./signal.js";

const classifyReplyRequest = (signal: FailoverSignal) =>
  resolveReplyFailoverFacts(signal, signal.message ?? "").providerRequestError;

const expectClassification = (signal: FailoverSignal, reason: string | null) =>
  expect(classifyFailoverSignal(signal)).toEqual(reason ? { kind: "reason", reason } : null);
function expectRequest(message: string, facet: string | null, code: string, status?: number) {
  const signal = { message, status };
  expect(classifyProviderRequestFacets(signal)).toBe(facet);
  expect(classifyReplyRequest(signal)).toMatchObject({ code });
}

it.each([
  [
    "invalid_request_error",
    "litellm.ContextWindowExceededError: litellm.BadRequestError: litellm._pre_call_checks: Context Window exceeded for given call. No models have context window large enough for this call.",
  ],
  [
    "server_error",
    "Upstream request failed: [400003] Input tokens exceed the model context limit.",
  ],
])("routes compatible provider %s input overflow to recovery", (type, message) => {
  expect(
    classifyFailoverSignal({
      status: 400,
      message: JSON.stringify({ error: { type, param: null, code: null, message } }),
    }),
  ).toEqual({ kind: "context_overflow" });
});

const representativeCorpusIds = new Set([
  "patterns-context-tgi-input",
  "patterns-context-tgi-total",
  "structured-tgi-output-only",
  "patterns-context-lmstudio-loaded-length-400",
  "billing-together-payment-required",
  "billing-proxy-subscription",
  "billing-google-depleted-prepayment-402",
  "billing-payment-required-plain-402",
  "billing-payment-required-bare-402",
  "billing-payment-required-code-rate-limit",
  "billing-payment-required-type-periodic-limit",
  "billing-payment-required-org-period",
  "billing-payment-required-bare-rate-limit",
  "http-structured-insufficient-quota",
  "xai-403-spending-limit",
  "billing-periodic-limit-402",
  "billing-zhipu-periodic-limit",
  "billing-minimax-chinese-usage-limit",
  "billing-subscription-quota-refresh",
  "billing-org-period",
  "patterns-claude-cli-session-limit",
  "patterns-claude-cli-plain-limit",
  "patterns-claude-cli-five-hour-limit",
  "retry-429-insufficient-quota-short",
  "billing-cloudflare-521",
  "retry-http-500",
  "retry-http2-502",
  "openrouter-missing-model",
  "billing-claude-conversation-missing",
  "gemini-project-without-sessions",
  "patterns-html-407",
  "bedrock-deprecated-temperature",
  "billing-context-reasoning-required",
  "billing-context-dashscope-range",
  "billing-context-siliconflow-max-seq-len",
  "billing-context-vllm-decoder-prompt",
  "billing-context-vllm-engine-prompt",
  "http-legacy-bad-request-normalized",
  "billing-image-dimension",
  "billing-image-size",
  "legacy-billing-a-006",
  "legacy-billing-a-034",
  "legacy-billing-a-058",
  "legacy-billing-a-073",
  "legacy-billing-b-003",
  "legacy-billing-b-028",
  "legacy-billing-b-037",
  "legacy-billing-b-055",
  "legacy-billing-b-079",
  "legacy-provider-matchers-024",
]);

it.each(failoverClassificationCorpus.filter(({ id }) => representativeCorpusIds.has(id)))(
  "$id [$source]",
  ({ signal, expected }) => expect(classifyFailoverSignal(signal)).toEqual(expected),
);
it.each([
  [{ status: 524, message: "The model is not available. Please try again later." }, "timeout"],
  [{ errorType: "server_error", message: "The model is not available." }, "server_error"],
  [
    {
      status: 529,
      message: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    },
    "overloaded",
  ],
  [{ message: "Selected model is at capacity. Please try a different model." }, "overloaded"],
] satisfies [FailoverSignal, string][])("keeps outages transient: %j", (signal, reason) => {
  expectClassification(signal, reason);
  expect(classifyReplyRequest(signal)?.code).not.toBe("provider_model_unavailable");
});

it("ignores an embedded 429 substring outside a status context", () =>
  expectClassification({ message: "request id req-4291 failed" }, null));

it.each([
  [
    "Google Generative AI API error (503): The service is currently unavailable. [code=UNAVAILABLE]",
    "server_error",
  ],
  ["Google Generative AI API error (429): Retry later.", "rate_limit"],
  [
    "Google Generative AI API error (503): The service is currently unavailable.",
    "rate_limit",
    429,
  ],
  ["Provider selected candidate (503) before request dispatch.", null],
  [
    'Invalid request: user text contained "Google Generative AI API error (503): unavailable".',
    null,
  ],
] satisfies [string, string | null, number?][])(
  "guards wrapped statuses: %s",
  (message, reason, status?: number) => expectClassification({ message, status }, reason),
);

it("classifies a bare HTTP 503 service-unavailable response as overloaded", () => {
  const message = "503 service unavailable";
  expectClassification({ message }, "overloaded");
  expect(classifyProviderRequestFacets({ message })).toBe("provider-internal-503");
  expect(classifyReplyRequest({ message })).toMatchObject({ code: "provider_internal_error" });
});

it("classifies billing evidence beyond 512 characters", () =>
  expect(isBillingErrorMessage(`insufficient credits ${"x".repeat(600)}`)).toBe(true));

it("rotates ambiguous 403 permissions without reply-level auth copy", () => {
  const message = "403 Forbidden: insufficient permissions";
  expectClassification({ message }, "auth");
  expect(classifyReplyRequest({ message, status: 403 })).toBeUndefined();
});

it("names the provider sign-in step for HTTP 401 failures", () => {
  const message = "unexpected status 401 Unauthorized: Invalid API key";
  const copy = classifyReplyRequest({ message, status: 401, provider: "meta" });
  expect(copy).toMatchObject({
    code: "provider_authentication_error",
    userMessage: expect.stringContaining("/login meta"),
  });
  expect(copy?.userMessage).toContain("switch to a working model with /model");
});

it("preserves model-unavailable guidance from the canonical reason", () => {
  const message = "Unknown model: openai/gpt-5.3-codex";
  expectClassification({ message }, "model_not_found");
  expect(classifyProviderRequestFacets({ message })).toBeNull();
  expect(classifyReplyRequest({ message })).toMatchObject({
    code: "provider_model_unavailable",
    userMessage: expect.stringContaining("Choose another model in the OpenClaw app"),
  });
});

it("recognizes Copilot's monthly quota without an HTTP status", () =>
  expectClassification(
    {
      provider: "github-copilot",
      message: "You have exceeded your monthly quota (Request ID: example)",
    },
    "rate_limit",
  ));

it("preserves quota guidance for generic provider text with HTTP 429 evidence", () =>
  expectRequest(
    "Something went wrong while processing your request. Please try again.",
    "quota-429",
    "provider_rate_limit_or_quota_error",
    429,
  ));
it("preserves authentication guidance for provider HTTP 401 failures", () => {
  const message =
    "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
  expect(classifyReplyRequest({ message, status: 401, code: "api_key_expired" })).toBeUndefined();
  expectRequest(message, null, "provider_authentication_error", 401);
});
it("preserves provider-internal guidance", () =>
  expectRequest(
    "server_error: An error occurred while processing your request. Please include the request ID req_123.",
    "provider-internal",
    "provider_internal_error",
  ));
it.each([
  "Custom tool call output is missing for call id: call_live_123.",
  "The number of toolResult blocks at messages.186.content exceeds the number of toolUse blocks of previous turn.",
  "400 Function call turn comes immediately after a user turn or after a function response turn.",
  "messages.1: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01A09q90qw90lq917835lq9.",
])("preserves conversation-state guidance for %s", (message) =>
  expectRequest(message, "conversation-state", "provider_conversation_state_error"),
);
const retirement =
  "glm-5.1 was retired at 2026-09-25 00:00:00 -0700 PDT (ref: synthetic-retirement)";

it.each([
  [{ status: 410, message: "Gone", details: [retirement] }, "model_not_found"],
  [{ message: "410 The account has been retired." }, "timeout"],
])("distinguishes model retirement from other HTTP 410s: %j", (signal, reason) =>
  expectClassification(signal, reason),
);
