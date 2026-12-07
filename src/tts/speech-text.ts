import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { countMarkdownFencedCodeChars } from "../../packages/markdown-core/src/ir.js";
import {
  MarkdownProjectionLimitError,
  projectBoundedSpeechMarkdown,
  stripMarkdown,
} from "../shared/text/strip-markdown.js";

export const CODE_HEAVY_SPOKEN_FALLBACK = "I've put the detailed response on screen.";

// At least half fenced-code content is unlikely to produce useful speech after stripping.
// Keep the threshold deterministic so Talk clients and providers hear the same fallback.
const CODE_HEAVY_FENCED_CHAR_RATIO = 0.5;

export function isCodeHeavySpeechText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  return countMarkdownFencedCodeChars(trimmed) / trimmed.length >= CODE_HEAVY_FENCED_CHAR_RATIO;
}

export function normalizeSpeechText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return "";
  }
  return stripMarkdown(trimmed, { linkStyle: "label", mode: "speech" }).trim();
}

export function prepareTalkSpeechText(
  text: string,
  maxTextLength: number,
  maxWorkUnits?: number,
): { text: string } | { error: string } {
  let spoken: string;
  try {
    spoken = projectBoundedSpeechMarkdown(text, {
      fencedCodeFallback: {
        minRatio: CODE_HEAVY_FENCED_CHAR_RATIO,
        text: CODE_HEAVY_SPOKEN_FALLBACK,
      },
      maxWorkUnits,
    });
  } catch (err) {
    if (!(err instanceof MarkdownProjectionLimitError)) {
      throw err;
    }
    return { error: "Talk Markdown exceeds the speech projection budget" };
  }
  if (!spoken) {
    return { error: "No speakable text after Markdown normalization" };
  }
  if (spoken.length <= maxTextLength) {
    return { text: spoken };
  }
  // Don't spend three units on a marker if it crowds out the first letter or number.
  const marker = "...";
  const hasSpeech = /[\p{L}\p{N}]/u;
  const prefix = truncateUtf16Safe(spoken, maxTextLength - marker.length);
  if (hasSpeech.test(prefix)) {
    return { text: prefix + marker };
  }
  const bounded = truncateUtf16Safe(spoken, maxTextLength);
  if (!bounded) {
    return { error: "No complete character fits within tts.maxTextLength" };
  }
  return hasSpeech.test(bounded)
    ? { text: bounded }
    : { error: "No speakable prefix fits within tts.maxTextLength" };
}
