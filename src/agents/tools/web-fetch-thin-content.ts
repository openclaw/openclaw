/**
 * Detects HTML pages that fetched fine but whose readable text is too thin to be the real page,
 * usually because the content is rendered by JavaScript after load.
 */
import { readHtmlAttribute } from "./web-fetch-attributes.js";

/** Why a page's extracted text was judged incomplete. */
export type ThinContentReason =
  | "empty-app-root"
  | "js-placeholder"
  | "noscript-only"
  | "short-text";

// Pages that fetch with 200 but need JavaScript tend to extract to a handful of words.
// On a sample of such pages from a maintainer server, every one extracted under 500 chars.
const SHORT_TEXT_MAX_CHARS = 500;
// Every rule only applies to pages whose extracted text is this short. Longer text is treated
// as real content, whatever placeholders or empty mount points the markup also carries.
const THIN_TEXT_MAX_CHARS = 2_000;
// Fetched HTML is untrusted. Each scan below visits every character a bounded number of
// times, and these caps keep the per-tag work constant.
const MAX_TAG_CHARS = 2_048;
const MAX_NOSCRIPT_TEXT_CHARS = 2 * THIN_TEXT_MAX_CHARS;

const APP_ROOT_IDS = new Set(["root", "__next", "app"]);

const JS_PLACEHOLDER_PATTERNS = [
  /\b(?:enable|turn on|activate)\s+javascript\b/i,
  /\bjavascript\s+(?:is\s+)?(?:required|disabled|needed|must be enabled)\b/i,
  /^[\s#*>_-]*loading(?:\s*(?:\.{1,3}|…))?[\s*_]*$/im,
];

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function stripMarkdownSyntax(value: string): string {
  return value.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[#*_>`]/g, " ");
}

/** True when short text is a "this page needs JavaScript" or bare "Loading…" placeholder. */
export function isJsPlaceholderText(value: string): boolean {
  const text = value.trim();
  return (
    text.length <= THIN_TEXT_MAX_CHARS &&
    JS_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(text))
  );
}

/**
 * Finds `<div id="root|__next|app">` with nothing inside: an SPA mount point the server never
 * filled. The cursor always resumes after the tag it just read, so the scan is linear even
 * for markup made of unterminated tags.
 */
function hasEmptyAppRoot(html: string, lower: string): boolean {
  let pos = 0;
  while (pos < lower.length) {
    const start = lower.indexOf("<div", pos);
    if (start === -1) {
      return false;
    }
    const tagEnd = lower.indexOf(">", start);
    if (tagEnd === -1) {
      return false;
    }
    pos = tagEnd + 1;
    if (tagEnd - start > MAX_TAG_CHARS) {
      continue;
    }
    const id = readHtmlAttribute(html.slice(start + 1, tagEnd), "id", "render");
    if (id === undefined || !APP_ROOT_IDS.has(id.trim().toLowerCase())) {
      continue;
    }
    let next = pos;
    while (next < lower.length && /\s/.test(lower.charAt(next))) {
      next += 1;
    }
    if (lower.startsWith("</div", next)) {
      return true;
    }
  }
  return false;
}

/** Collects the text inside `<noscript>` blocks, up to a small cap, in one linear pass. */
function readNoscriptText(html: string, lower: string): string {
  let collected = "";
  let pos = 0;
  while (pos < lower.length && collected.length < MAX_NOSCRIPT_TEXT_CHARS) {
    const start = lower.indexOf("<noscript", pos);
    if (start === -1) {
      break;
    }
    const openEnd = lower.indexOf(">", start);
    if (openEnd === -1) {
      break;
    }
    const close = lower.indexOf("</noscript", openEnd);
    if (close === -1) {
      break;
    }
    let inTag = false;
    const blockEnd = Math.min(close, openEnd + 1 + 8 * MAX_NOSCRIPT_TEXT_CHARS);
    for (let i = openEnd + 1; i < blockEnd; i += 1) {
      const character = html.charAt(i);
      if (character === "<") {
        inTag = true;
        collected += " ";
      } else if (character === ">") {
        inTag = false;
      } else if (!inTag) {
        collected += character;
      }
    }
    collected += " ";
    pos = close + 1;
  }
  return collapseWhitespace(collected);
}

/**
 * Returns the first rule that marks the extracted text as incomplete, or undefined when the text
 * looks like the real page. Rules are ordered from strongest to weakest signal.
 */
export function detectThinHtmlContent(params: {
  html: string;
  text: string;
}): ThinContentReason | undefined {
  const text = params.text.trim();
  if (text.length > THIN_TEXT_MAX_CHARS) {
    return undefined;
  }
  // ASCII-only folding keeps offsets aligned with the original markup.
  const lower = params.html.replace(/[A-Z]/g, (character) => character.toLowerCase());
  if (hasEmptyAppRoot(params.html, lower)) {
    return "empty-app-root";
  }
  if (isJsPlaceholderText(text)) {
    return "js-placeholder";
  }
  const visibleText = collapseWhitespace(stripMarkdownSyntax(text));
  if (visibleText && lower.includes("<noscript")) {
    if (readNoscriptText(params.html, lower).includes(visibleText)) {
      return "noscript-only";
    }
  }
  // A page that loads no script cannot be waiting on one, so short static pages are left alone.
  if (text.length < SHORT_TEXT_MAX_CHARS && lower.includes("<script")) {
    return "short-text";
  }
  return undefined;
}

/**
 * Warning for a thin page no fetch provider could improve. Short text alone is weak evidence
 * (plenty of real pages are short), so only the structural and placeholder rules warn.
 */
export function formatThinContentWarning(reason: ThinContentReason): string | undefined {
  return reason === "short-text"
    ? undefined
    : "This page appears to need JavaScript to render, so the extracted text may be incomplete.";
}
