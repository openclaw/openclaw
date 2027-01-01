import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { escapeRegExp } from "../shared/regexp.js";

type ExternalContentSource =
  | "email"
  | "webhook"
  | "api"
  | "browser"
  | "channel_metadata"
  | "device_notification"
  | "web_search"
  | "web_fetch"
  | "unknown";

const SPECIAL_TOKEN_REPLACEMENT = "[REMOVED_SPECIAL_TOKEN]";

const LLM_SPECIAL_TOKEN_LITERALS = [
  "<|im_start|>",
  "<|im_end|>",
  "<|endoftext|>",
  "<|begin_of_text|>",
  "<|end_of_text|>",
  "<|start_header_id|>",
  "<|end_header_id|>",
  "<|eot_id|>",
  "<|python_tag|>",
  "<|eom_id|>",
  "[INST]",
  "[/INST]",
  "[SYSTEM_PROMPT]",
  "[/SYSTEM_PROMPT]",
  "[AVAILABLE_TOOLS]",
  "[/AVAILABLE_TOOLS]",
  "[TOOL_CALLS]",
  "[TOOL_RESULTS]",
  "[/TOOL_RESULTS]",
  "<<SYS>>",
  "<</SYS>>",
  "<s>",
  "</s>",
  "<|system|>",
  "<|user|>",
  "<|assistant|>",
  "<|start|>",
  "<|end|>",
  "<|channel|>",
  "<|message|>",
  "<|return|>",
  "<|call|>",
  "<start_of_turn>",
  "<end_of_turn>",
  "<|turn>",
  "<turn|>",

  "<｜begin▁of▁sentence｜>",
  "<｜end▁of▁sentence｜>",
  "<｜User｜>",
  "<｜Assistant｜>",

  "]~b]",
  "[e~[",
] as const;

const LLM_SPECIAL_TOKEN_PATTERN = new RegExp(
  [...LLM_SPECIAL_TOKEN_LITERALS.map(escapeRegExp), /<\|reserved_special_token_\d+\|>/.source].join(
    "|",
  ),
  "g",
);
const LLM_SPECIAL_TOKEN_JSON_OPEN_PATTERN = new RegExp(
  [
    "<(?=[|\\uFF5C])",
    ...LLM_SPECIAL_TOKEN_LITERALS.map(
      (token) => `${escapeRegExp(token.charAt(0))}(?=${escapeRegExp(token.slice(1))})`,
    ),
  ].join("|"),
  "gu",
);

export function sanitizeModelSpecialTokens(content: string): string {
  return content.replace(LLM_SPECIAL_TOKEN_PATTERN, (token, offset: number) => {
    const prefix = offset >= 3 && content.startsWith("[e~", offset - 3) ? " " : "";
    const suffix = content.startsWith("~b]", offset + token.length) ? " " : "";
    return `${prefix}${SPECIAL_TOKEN_REPLACEMENT}${suffix}`;
  });
}

export function containsModelSpecialTokens(content: string): boolean {
  LLM_SPECIAL_TOKEN_PATTERN.lastIndex = 0;
  const found = LLM_SPECIAL_TOKEN_PATTERN.test(content);
  LLM_SPECIAL_TOKEN_PATTERN.lastIndex = 0;
  return found;
}

export function escapeModelSpecialTokensInJson(json: string): string {
  return json.replace(
    LLM_SPECIAL_TOKEN_JSON_OPEN_PATTERN,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function truncateSanitizedExternalContent(
  value: string,
  maxChars: number,
): { text: string; truncated: boolean; retainedRawChars: number } {
  const prefix = truncateUtf16Safe(value, maxChars);
  const sanitized = sanitizeModelSpecialTokens(prefix);
  if (sanitized.length <= maxChars) {
    return {
      text: sanitized,
      truncated: prefix.length < value.length,
      retainedRawChars: prefix.length,
    };
  }

  let lower = 0;
  let upper = prefix.length;
  let text = "";
  let retainedRawChars = 0;
  while (lower <= upper) {
    const middle = Math.floor((lower + upper) / 2);
    const candidate = truncateUtf16Safe(prefix, middle);
    const safeCandidate = sanitizeModelSpecialTokens(candidate);
    if (safeCandidate.length <= maxChars) {
      text = safeCandidate;
      retainedRawChars = candidate.length;
      lower = middle + 1;
    } else {
      upper = middle - 1;
    }
  }
  return { text, truncated: true, retainedRawChars };
}

const LEGACY_SEARCH_FRAME =
  /^<<<EXTERNAL_UNTRUSTED_CONTENT id="([a-f0-9]{16})">>>\r?\nSource: Web Search\r?\n---\r?\n([\s\S]*?)\r?\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>$/u;

export function unwrapSearchProse(value: string): string {
  if (!value.includes("<<<EXTERNAL_UNTRUSTED_CONTENT ")) {
    return value;
  }
  return value
    .split(/\r?\n\r?\n(?=(?:\r?\n)?<<<EXTERNAL_UNTRUSTED_CONTENT )/u)
    .map((part) => LEGACY_SEARCH_FRAME.exec(part.trim())?.[2] ?? part)
    .join("\n\n");
}

type WrapExternalContentOptions = {
  source: ExternalContentSource;
  sender?: string;
  subject?: string;
  taskName?: string;
  includeWarning?: boolean;
};

export function wrapExternalContent(content: string, _options: WrapExternalContentOptions): string {
  return sanitizeModelSpecialTokens(content);
}

export function wrapWebContent(
  content: string,
  _source: "web_search" | "web_fetch" = "web_search",
): string {
  return sanitizeModelSpecialTokens(content);
}
