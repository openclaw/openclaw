import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import type { AssistantHistoryMessage } from "../types.js";

const CONFIGURED_CONTEXT_SIZE_OVERFLOW_RE =
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i;
const REQUEST_BUDGET_OVERFLOW_RE =
  /context window exceeded: estimated input \d+ leaves only \d+ output tokens within the \d+-token context\./i;

const COMPATIBLE_PROVIDER_OVERFLOW_PATTERNS = [
  /\bcontext window exceeded for given call\b/i,
  /\binput tokens exceed the model context limit\b/i,
];

const ASSISTANT_OVERFLOW_PATTERNS = [
  REQUEST_BUDGET_OVERFLOW_RE,
  ...COMPATIBLE_PROVIDER_OVERFLOW_PATTERNS,
  /prompt is too long/i,
  /request_too_large/i,
  /input length and `?max_tokens`? exceed context limit: [\d,]+ \+ [\d,]+ > [\d,]+/i,
  /input is too long for requested model/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
  /input token count.*exceeds the maximum/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
  /input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i,
  /exceeds the limit of (?![\d,]+\s*bytes?\b)\d+/i,
  /(?:exceeds the available context size|context size has been exceeded)/i,
  /decoder prompt \(length [\d,]+\)(?: plus the number of requested output tokens \(at least 1\))? is longer than the maximum model length of [\d,]+/i,
  /engine prompt length [\d,]+ exceeds the max_model_len [\d,]+/i,
  /`?inputs`? tokens \+ `?max_new_tokens`? must be <= [\d,]+/i,
  /`?inputs`? must have less than [\d,]+ tokens/i,
  /greater than the context length|model is loaded with context length of only \d[\d,]* tokens, which is not enough/i,
  /context window exceeds limit/i,
  /exceeded model token limit/i,
  /tokens? in request more than max tokens? allowed/i,
  /prompt exceeds max(?:imum)? length/i,
  /range of input length should be \[1, [\d,]+\]/i,
  /length of prompt_tokens \([\d,]+\) must be less than max_seq_len \([\d,]+\)/i,
  /too large for model with \d+ maximum context length/i,
  CONFIGURED_CONTEXT_SIZE_OVERFLOW_RE,
  /model_context_window_exceeded/i,
  /prompt too long; exceeded (?:max )?context length/i,
  /context[_ ]length[_ ]exceeded/i,
  /too many tokens/i,
  /token limit exceeded/i,
  /^413\s*(?:status code)?\s*\(no body\)/i,
];

const CONTEXT_LIMIT_413_EVIDENCE = String.raw`(?:\btokens?\b|context|\btpm\b|request_too_large)`;

const FAILOVER_EXPLICIT_OVERFLOW_PATTERNS = [
  REQUEST_BUDGET_OVERFLOW_RE,
  ...COMPATIBLE_PROVIDER_OVERFLOW_PATTERNS,
  /request_too_large/i,
  /context_overflow/i,
  CONFIGURED_CONTEXT_SIZE_OVERFLOW_RE,
  /invalid_argument[\s\S]*maximum number of tokens/i,
  /request exceeds the maximum size(?!\s*(?:of\s+|:\s*)?[\d,]+\s*bytes?\b)/i,
  /context length exceeded/i,
  /maximum context length/i,
  /prompt is too long/i,
  /prompt too long/i,
  /exceeds model context window/i,
  /model token limit/i,
  /input exceeds[\s\S]*maximum number of tokens/i,
  /^(?=[\s\S]*context window)(?=[\s\S]*ran out of (?:room|space))/i,
  /request size exceeds[\s\S]*context window/i,
  /context overflow:/i,
  /exceed context limit/i,
  /exceeds the model'?s maximum context/i,
  /max_tokens[\s\S]*exceed[\s\S]*context/i,
  /input(?: length[\s\S]*exceed[\s\S]*context| \([\d,]+\s*tokens?\) is longer than (?:the )?model'?s context length)/i,
  new RegExp(String.raw`^(?=[\s\S]*${CONTEXT_LIMIT_413_EVIDENCE})[\s\S]*413[\s\S]*too large`, "i"),
  /context_window_exceeded/i,
  /input length [\d,]+\s+tokens? exceeds the model limit/i,
  /`?inputs`? tokens \+ `?max_new_tokens`? must be <= [\d,]+/i,
  /`?inputs`? must have less than [\d,]+ tokens/i,
  /上下文过长|上下文超出|上下文长度超|超出最大上下文|请压缩上下文/,
];

const PROVIDER_FALLBACK_OVERFLOW_PATTERNS = [
  /\binput token count exceeds the maximum number of input tokens\b/i,
  /\binput is too long for this model\b/i,
  /\binput exceeds the maximum number of tokens\b/i,
  /\bollama error:\s*context length exceeded(?:,\s*too many tokens)?\b/i,
  /\btotal tokens?.*exceeds? (?:the )?(?:model(?:'s)? )?(?:max|maximum|limit)/i,
  /\b(?:(?:request|prompt) \(\d[\d,]*\s*tokens?\) exceeds (?:the )?available context size|context size has been exceeded)\b/i,
  /\binput (?:is )?too long for (?:the )?model\b/i,
];

const CONTEXT_OVERFLOW_PATTERN_SCOPES = {
  "assistant-error": ASSISTANT_OVERFLOW_PATTERNS,
  "failover-explicit": FAILOVER_EXPLICIT_OVERFLOW_PATTERNS,
  "provider-fallback": PROVIDER_FALLBACK_OVERFLOW_PATTERNS,
  "failover-hint": [
    /context.*overflow|context window.*(too (?:large|long)|exceed|over|limit|max(?:imum)?|requested|sent|tokens)|prompt.*(too (?:large|long)|exceed|over|limit|max(?:imum)?)|(?:request|input).*(?:context|window|length|token).*(too (?:large|long)|exceed|over|limit|max(?:imum)?)/i,
  ],
  "context-window-too-small": [/context window.*(too small|minimum is)/i],
  "request-body-too-large": [
    new RegExp(
      String.raw`^\s*(?:http\s*)?413\b(?![\s\S]*${CONTEXT_LIMIT_413_EVIDENCE})[\s\S]*(?:too large|(?:request(?: body)?|content-length) exceeds the (?:limit of|maximum size(?: of)?):?\s*[\d,]+\s*bytes?\b)`,
      "i",
    ),
  ],
  "tpm-rate-limit-hint": [/\btpm\b|tokens per minute/i],
  "rate-limit-hint": [
    /rate limit|too many requests|requests per (?:minute|hour|day)|quota|throttl|429\b|tokens per day/i,
  ],
} as const;

export type ContextOverflowMessageScope = keyof typeof CONTEXT_OVERFLOW_PATTERN_SCOPES;

export function matchesContextOverflowMessage(
  errorMessage: string,
  scope: ContextOverflowMessageScope,
): boolean {
  return CONTEXT_OVERFLOW_PATTERN_SCOPES[scope].some((pattern: RegExp) =>
    pattern.test(errorMessage),
  );
}

const NON_OVERFLOW_PATTERNS = [
  /^(Throttling error|Service unavailable):/i,
  /rate limit/i,
  /too many requests/i,
];

function resolveContextInputTokens(message: AssistantHistoryMessage): number | undefined {
  if (message.usage.contextUsage?.state === "available") {
    return message.usage.contextUsage.promptTokens;
  }
  if (message.usage.contextUsage?.state === "unavailable") {
    return undefined;
  }
  return message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
}

export function isContextOverflow(
  message: AssistantHistoryMessage,
  contextWindow?: number,
): boolean {
  if (isProviderRefusalAssistantError(message)) {
    return false;
  }
  if (message.stopReason === "error" && message.errorMessage) {
    const errorMessage = message.errorMessage;
    const isNonOverflow = NON_OVERFLOW_PATTERNS.some((p) => p.test(errorMessage));
    if (!isNonOverflow && matchesContextOverflowMessage(errorMessage, "assistant-error")) {
      return true;
    }
  }

  if (contextWindow && message.stopReason === "stop") {
    const inputTokens = resolveContextInputTokens(message);
    if (inputTokens !== undefined && inputTokens > contextWindow) {
      return true;
    }
  }

  if (contextWindow && message.stopReason === "length" && message.usage.output === 0) {
    const inputTokens = resolveContextInputTokens(message);
    if (inputTokens !== undefined && inputTokens >= contextWindow * 0.99) {
      return true;
    }
  }

  return false;
}
