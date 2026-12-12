import { readHtmlAttribute } from "./web-fetch-attributes.js";

export type ThinContentReason =
  | "empty-app-root"
  | "js-placeholder"
  | "noscript-only"
  | "short-text";

const SHORT_TEXT_MAX_CHARS = 500;
const THIN_TEXT_MAX_CHARS = 2_000;
const MAX_TAG_CHARS = 2_048;
const MAX_NOSCRIPT_TEXT_CHARS = 2 * THIN_TEXT_MAX_CHARS;

const APP_ROOT_IDS = new Set(["root", "__next", "app"]);

const LOADING_LINE = /^[\s#*>_-]*loading(?:\s*(?:\.{1,3}|…))?[\s*_]*$/im;
const JS_NOTICE_SENTENCE =
  /^(?:(?:(?:you (?:need|have) to|please)\s+)?(?:enable|turn on|activate)\s+javascript|javascript\s+(?:is\s+)?(?:required|disabled|needed|must be enabled)|this (?:app|page|site|website) (?:requires|needs) javascript)\b[^.!?]{0,80}[.!?]?$/i;

function isJsNoticeLine(line: string): boolean {
  const sentences = line
    .replace(/[#*_>`]/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+/);
  return sentences.length > 0 && sentences.every((sentence) => JS_NOTICE_SENTENCE.test(sentence));
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function stripMarkdownSyntax(value: string): string {
  return value.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[#*_>`]/g, " ");
}

export function isJsPlaceholderText(value: string): boolean {
  const text = value.trim();
  return (
    text.length <= THIN_TEXT_MAX_CHARS &&
    (LOADING_LINE.test(text) || text.split(/\n/).some((line) => isJsNoticeLine(line)))
  );
}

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

export function detectThinHtmlContent(params: {
  html: string;
  text: string;
}): ThinContentReason | undefined {
  const text = params.text.trim();
  if (text.length > THIN_TEXT_MAX_CHARS) {
    return undefined;
  }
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
  if (text.length < SHORT_TEXT_MAX_CHARS && lower.includes("<script")) {
    return "short-text";
  }
  return undefined;
}

export function formatThinContentWarning(reason: ThinContentReason): string | undefined {
  return reason === "short-text"
    ? undefined
    : "This page appears to need JavaScript to render, so the extracted text may be incomplete. " +
        "To read the rendered page, open it with the browser tool if it is available.";
}
