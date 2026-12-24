import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isLikelyContextOverflowError } from "../failover/context-overflow.js";

export function isCompactionFailureError(errorMessage?: string): boolean {
  if (!errorMessage) {
    return false;
  }
  const lower = normalizeLowercaseStringOrEmpty(errorMessage);
  return (
    (lower.includes("summarization failed") || lower.includes("compaction")) &&
    (isLikelyContextOverflowError(errorMessage) || lower.includes("context overflow"))
  );
}

const OBSERVED_OVERFLOW_TOKEN_PATTERNS = [
  /(?:request|prompt)\s+\(([\d,]+)\s+tokens?\)\s+exceeds\s+(?:the\s+)?available context size/i,
  /Trying to keep the first\s+([\d,]+)\s+tokens/i,
  /tokens to keep from the initial prompt\s+\(([\d,]+)\)\s+is greater than the context length/i,
  /decoder prompt \(length ([\d,]+)\)/i,
  /engine prompt length ([\d,]+) exceeds the max_model_len/i,
  /"n_prompt_tokens"\s*:\s*(\d+)\s*[,}]/i,
  /input length(?:\s+and\s+max_tokens)?\s+exceed\s+context(?:\s+limit|\s+window)?\s*\(i\.e\s*([\d,]+)\s*\+\s*([\d,]+)\s*>\s*[\d,]+\)/i,
  /input length\s+and\s+`max_tokens`\s+exceed\s+context\s+limit:\s*([\d,]+)\s*\+\s*([\d,]+)\s*>\s*[\d,]+/i,

  /prompt is too long:\s*([\d,]+)\s+tokens\s*>\s*[\d,]+\s+maximum/i,
  /prompt is too long:\s*([\d,]+)\s*,\s*model maximum context length\s*:\s*[\d,]+/i,
  /requested\s+([\d,]+)\s+tokens/i,
  /token limit\s*:\s*[\d,]+\s*\(requested\s*:\s*([\d,]+)\)/i,
  /resulted in\s+([\d,]+)\s+tokens/i,
];

export function extractObservedOverflowTokenCount(errorMessage?: string): number | undefined {
  if (!errorMessage) {
    return undefined;
  }

  for (const pattern of OBSERVED_OVERFLOW_TOKEN_PATTERNS) {
    const counts = errorMessage
      .match(pattern)
      ?.slice(1)
      .map((capture) => {
        const raw = capture.replaceAll(",", "");
        return raw ? Number(raw) : Number.NaN;
      });
    if (
      counts?.every(
        (count, index) => Number.isFinite(count) && (index === 0 ? count > 0 : count >= 0),
      )
    ) {
      return Math.floor(counts.reduce((sum, count) => sum + count, 0));
    }
  }

  return undefined;
}

const OBSERVED_OVERFLOW_CONTEXT_PATTERNS = [
  /available context size\s+\(([\d,]+)\s+tokens?\)/i,
  /maximum context length (?:is|of)\s+([\d,]+)\s+tokens/i,
  /context length (?:of|is) only\s+([\d,]+)\s+tokens/i,
  /greater than the context length\s+\(([\d,]+)\)/i,
  /longer than the model'?s context length\s+\(([\d,]+)\s+tokens?\)/i,
  /longer than the maximum model length of\s+([\d,]+)/i,
  /exceeds the max_model_len\s+([\d,]+)/i,
  /"n_ctx"\s*:\s*(\d+)\s*[,}]/i,
  // OpenAI has a similar sentence about its output limit. It continues after "tokens".
  /max_completion_tokens is too large: [\d,]+\.\s*This model supports at most ([\d,]+) completion tokens\./i,
  /cannot be greater than max_model_len=(?:max_total_tokens=)?([\d,]+)/i,
];

// vLLM's "at least" count is only a lower bound. It is useful when it alone exceeds the limit.
const OBSERVED_OVERFLOW_INPUT_PATTERNS = [
  /([\d,]+)\s+tokens from the input messages/i,
  /(?:input|input length|decoder prompt) \((?:length )?([\d,]+)(?: tokens)?\) (?:is|plus|exceeds)/i,
  /\(([\d,]+) in the messages,\s*[\d,]+ in the completion\)/i,
  /(?:your request has|contains|contains at least(?=[^.]* which exceeds)) ([\d,]+) input tokens/i,
];

export function extractObservedOverflowContextWindow(errorMessage?: string): number | undefined {
  return extractFirstTokenCount(OBSERVED_OVERFLOW_CONTEXT_PATTERNS, errorMessage);
}

export function extractObservedOverflowInputTokens(errorMessage?: string): number | undefined {
  // vLLM 0.16 and 0.17 cut a long prompt to L - R + 1 tokens. Only a larger count is exact.
  const passed = /You passed (\d+) input tokens and requested (\d+) .* length is only (\d+)/i;
  const [, input = 0, output = 0, limit = 0] = errorMessage?.match(passed)?.map(Number) ?? [];
  if (input > limit - output + 1) {
    return input;
  }
  return extractFirstTokenCount(OBSERVED_OVERFLOW_INPUT_PATTERNS, errorMessage);
}

function extractFirstTokenCount(patterns: RegExp[], errorMessage?: string): number | undefined {
  for (const pattern of patterns) {
    const capture = errorMessage?.match(pattern)?.[1];
    const tokens = capture ? Number(capture.replaceAll(",", "")) : Number.NaN;
    if (Number.isSafeInteger(tokens) && tokens > 0) {
      return tokens;
    }
  }
  return undefined;
}
