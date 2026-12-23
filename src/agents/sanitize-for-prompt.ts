import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

export function sanitizeForPromptLiteral(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "");
}

export function neutralizePromptControlMarkers(value: string): string {
  return value.replaceAll("<!--", "&lt;!--");
}

export function hasPromptUnsafeControlCharacter(value: string): boolean {
  return sanitizeForPromptLiteral(value) !== value;
}

type PromptDataBlockParams = {
  label: string;
  text: string;
  maxChars?: number;
  maxEscapedChars?: number;
  truncationMarker?: string;
  encoding?: "markup" | "verbatim";
};

const PROMPT_DATA_STRUCTURAL_MARKUP_RES = [
  /<(?=\s*\/?\s*(?:prompt-data|untrusted-text)|!--\s*\/?\s*openclaw:)/giu,
  /<(?=<<[A-Z][A-Z0-9_]*(?:[ \t][^\n>]*)?>>>)/gu,
];
const PROMPT_UNSAFE_EXCEPT_TAB_RE = /(?!\t)[\p{Cc}\p{Cf}\u2028\u2029]/gu;

function encodePromptData(value: string, encoding: PromptDataBlockParams["encoding"]): string[] {
  if (encoding !== "verbatim") {
    return Array.from(value, (char) => (char === "<" ? "&lt;" : char === ">" ? "&gt;" : char));
  }
  const structural = new Set(
    PROMPT_DATA_STRUCTURAL_MARKUP_RES.flatMap((pattern) =>
      Array.from(value.matchAll(pattern), (match) => match.index),
    ),
  );
  const units: string[] = [];
  let offset = 0;
  for (const char of value) {
    units.push(structural.has(offset) ? "&lt;" : char);
    offset += char.length;
  }
  return units;
}

function joinPromptDataPrefix(
  units: readonly string[],
  maxChars: number,
): { text: string; truncated: boolean } {
  let text = "";
  for (const unit of units) {
    if (text.length + unit.length > maxChars) {
      return { text, truncated: true };
    }
    text += unit;
  }
  return { text, truncated: false };
}

export function wrapPromptDataBlock(params: PromptDataBlockParams): string {
  const verbatim = params.encoding === "verbatim";
  const normalizedLines = params.text.replace(/\r\n?/g, "\n").split("\n");
  const sanitizedLines = normalizedLines
    .map((line) =>
      verbatim ? line.replace(PROMPT_UNSAFE_EXCEPT_TAB_RE, "") : sanitizeForPromptLiteral(line),
    )
    .join("\n");
  const trimmed = sanitizedLines.trim();
  if (!trimmed) {
    return "";
  }
  const maxChars = typeof params.maxChars === "number" && params.maxChars > 0 ? params.maxChars : 0;
  const rawTruncated = maxChars > 0 && trimmed.length > maxChars;
  const capped = rawTruncated && maxChars > 0 ? truncateUtf16Safe(trimmed, maxChars) : trimmed;
  const units = encodePromptData(capped, params.encoding);
  const maxEscapedChars = Math.max(0, params.maxEscapedChars ?? 0);
  let escaped: string;
  if (maxEscapedChars > 0) {
    const bounded = joinPromptDataPrefix(units, maxEscapedChars);
    if (rawTruncated || bounded.truncated) {
      const marker = joinPromptDataPrefix(
        encodePromptData(params.truncationMarker ?? "", params.encoding),
        maxEscapedChars,
      ).text;
      const contentBudget = Math.max(0, maxEscapedChars - marker.length);
      escaped = `${joinPromptDataPrefix(units, contentBudget).text}${marker}`;
    } else {
      escaped = bounded.text;
    }
  } else {
    escaped = units.join("");
  }
  return [`${params.label}:`, "<prompt-data>", escaped, "</prompt-data>"].join("\n");
}
