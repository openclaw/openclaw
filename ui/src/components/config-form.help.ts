const ABBREVIATION = /(?:\b(?:e\.g|i\.e|etc|vs|cf|approx|incl|min|max|sec|no)|\.\w)\.$/i;
const DEFAULT_NOTE = /\s*\((?:default|defaults to)\b[^()]*\)/gi;
const ONE_LINE_CHARS = { beside: 50, full: 80 };

const plainWords = (text: string) => text.replace(/\([^()]*\)|[^\p{L}\p{N}]/gu, "").toLowerCase();

function firstSentenceEnd(text: string): number {
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      quoted = !quoted;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
    }
    if (depth > 0 || quoted) {
      continue;
    }
    if (char === "。" || char === "！" || char === "？") {
      return index + 1;
    }
    const next = text[index + 1];
    if ((char === "." || char === "!" || char === "?") && (next === undefined || next === " ")) {
      if (char === "." && ABBREVIATION.test(text.slice(0, index + 1))) {
        continue;
      }
      return index + 1;
    }
    if ((char === ":" || char === ";") && next === " " && index >= 16) {
      return index;
    }
  }
  return text.length;
}

export function summarizeConfigHelp(
  help: string | undefined,
  width: keyof typeof ONE_LINE_CHARS = "full",
  label?: string,
): {
  summary: string;
  clipped: boolean;
} {
  const text = (help ?? "").trim().replace(/\s+/g, " ");
  if (!text) {
    return { summary: "", clipped: false };
  }
  const end = firstSentenceEnd(text);
  const sentence = text.slice(0, end).trim();
  const summary = sentence.replace(DEFAULT_NOTE, "");
  if (label && plainWords(summary) === plainWords(label)) {
    return { summary: "", clipped: sentence !== text || summary.includes("(") };
  }
  return {
    summary,
    clipped: sentence !== text || summary !== sentence || summary.length > ONE_LINE_CHARS[width],
  };
}
