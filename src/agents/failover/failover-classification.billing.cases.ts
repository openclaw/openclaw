import {
  type FailoverClassificationCorpusRow,
  billingSource,
  httpSource,
  messageRows,
  failoverSignalRows,
  patternsSource,
  reason,
} from "./failover-classification.corpus.test-support.js";
export const billingCases = [
  ...failoverSignalRows(billingSource, reason("billing"), [
    [
      "billing-together-payment-required",
      {
        provider: "together",
        message:
          "402 Payment Required: The account associated with this API key has reached its maximum allowed monthly spending limit.",
      },
    ],
    [
      "billing-proxy-subscription",
      { message: "402 No available asset for API access, please purchase a subscription" },
    ],
    [
      "billing-google-depleted-prepayment-402",
      {
        provider: "google",
        status: 402,
        message:
          'Google Interactions API error HTTP 402: {"error":{"code":402,"message":"Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.","status":"RESOURCE_EXHAUSTED"}}',
      },
    ],
  ]),
  {
    id: "patterns-xai-spending-limit",
    source: patternsSource,
    signal: {
      provider: "xai",
      message:
        '429 {"code":"Some resource has been exhausted","error":"Your team team-redacted has either used all available credits or reached its monthly spending limit. To continue making API requests, please purchase more credits or raise your spending limit."}',
    },
    expected: reason("billing"),
  },
  {
    id: "http-structured-insufficient-quota",
    source: httpSource,
    signal: {
      status: 429,
      code: "insufficient_quota",
      errorType: "rate_limit_error",
      message: "Provider API error (429): Quota exceeded",
      details: ["insufficient_quota"],
    },
    expected: reason("billing"),
  },
  {
    id: "xai-403-spending-limit",
    source: "extensions/xai/index.test.ts",
    signal: {
      provider: "xai",
      message:
        '403 {"code":"The caller does not have permission to execute the specified operation","error":"Your team team-redacted has either used all available credits or reached its monthly spending limit. To continue making API requests, please purchase more credits or raise your spending limit."}',
    },
    expected: reason("billing"),
  },
  ...messageRows(billingSource, reason("billing"), [
    {
      id: "billing-periodic-limit-402",
      message: "402 Payment Required: Weekly/Monthly Limit Exhausted",
    },
    {
      id: "billing-payment-required-plain-402",
      message: 'HTTP 402 {"error":{"code":"payment_required","message":"Payment required"}}',
    },
    {
      id: "billing-payment-required-bare-402",
      message: "402 payment_required",
    },
    {
      id: "billing-claude-cli-out-of-usage-credits",
      message:
        "You're out of usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.",
    },
  ]),
] satisfies readonly FailoverClassificationCorpusRow[];
