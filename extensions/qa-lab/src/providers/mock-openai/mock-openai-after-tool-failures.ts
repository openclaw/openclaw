import type { MockScenarioState, QaMockProviderFailure } from "./mock-openai-contracts.js";

const QA_PROVIDER_HTTP_503_AFTER_TOOL_PROMPT_RE = /provider http 503 after tool qa check/i;
const QA_PROVIDER_HTTP_429_AFTER_TOOL_PROMPT_RE = /provider http 429 after tool qa check/i;

const QA_PROVIDER_HTTP_429_INITIAL_PROMPT_RE = /provider http 429 initial qa check/i;

export function resolveQaHttpFailure(
  text: string,
  hasToolOutput: boolean,
  state: MockScenarioState,
): QaMockProviderFailure | undefined {
  if (hasToolOutput && QA_PROVIDER_HTTP_503_AFTER_TOOL_PROMPT_RE.test(text)) {
    return {
      status: 503,
      type: "server_error",
      message: "Service Unavailable",
      retryAfterSeconds: 120,
    };
  }
  const rateLimitPrompt = hasToolOutput
    ? QA_PROVIDER_HTTP_429_AFTER_TOOL_PROMPT_RE
    : QA_PROVIDER_HTTP_429_INITIAL_PROMPT_RE;
  if (!state.rateLimitInjected && rateLimitPrompt.test(text)) {
    state.rateLimitInjected = true;
    return {
      status: 429,
      type: "tokens",
      code: "rate_limit_exceeded",
      message: "Rate limit reached for QA tokens per min (TPM). Please try again in 10ms.",
      retryAfterMs: 10,
    };
  }
  return undefined;
}
