import { skipWhitespace } from "../../tool-call-repair/src/grammar.js";
import { INTERNAL_TRACE_LINE_RE } from "./assistant-text-transforms.js";
import {
  findMarkdownCodeRegions as findCodeRegions,
  findMarkdownCodeSpans,
} from "./markdown-code-regions.js";
import { isInsideCode } from "./reasoning-tag-syntax.js";

type FinalTagMatch = {
  index: number;
  text: string;
  isClose: boolean;
  isSelfClosing: boolean;
};

export const FINAL_TAG_NAME = "final";
const FINAL_TAG_CANDIDATE_RE = /<[^<>]*>/g;
const FINAL_TAG_PROBE_RE = /<(?:\s*\/)?\s*final(?=[\s/>]|$)/i;

function parseAttributeList(text: string): boolean {
  const attribute = /[^\s=/"'<>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?/y;
  let index = skipWhitespace(text, 0);
  while (index < text.length) {
    attribute.lastIndex = index;
    if (!attribute.test(text)) {
      return false;
    }
    index = skipWhitespace(text, attribute.lastIndex);
  }
  return true;
}

function parseFinalTag(text: string): Omit<FinalTagMatch, "index" | "text"> | null {
  let body = text.slice(1, -1).trimStart();
  let isClose = false;
  if (body.startsWith("/")) {
    isClose = true;
    body = body.slice(1).trimStart();
  }

  if (!body.toLowerCase().startsWith(FINAL_TAG_NAME)) {
    return null;
  }
  const boundary = body[FINAL_TAG_NAME.length] ?? "";
  if (boundary && !/\s/.test(boundary) && boundary !== "/") {
    return null;
  }

  let rest = body.slice(FINAL_TAG_NAME.length);
  if (isClose) {
    return rest.trim().length === 0 ? { isClose: true, isSelfClosing: false } : null;
  }

  const trimmedRest = rest.trimEnd();
  const isSelfClosing = trimmedRest.endsWith("/");
  rest = isSelfClosing ? trimmedRest.slice(0, -1) : rest;
  if (!parseAttributeList(rest)) {
    return null;
  }
  return { isClose: false, isSelfClosing };
}

export function findFinalTagMatches(text: string): FinalTagMatch[] {
  if (!FINAL_TAG_PROBE_RE.test(text)) {
    return [];
  }
  const matches: FinalTagMatch[] = [];
  for (const match of text.matchAll(FINAL_TAG_CANDIDATE_RE)) {
    const tagText = match[0];
    const parsed = parseFinalTag(tagText);
    if (!parsed) {
      continue;
    }
    matches.push({
      index: match.index,
      text: tagText,
      ...parsed,
    });
  }
  return matches;
}

export function selectFinalText(
  processed: string,
  initiallyInFinal: boolean,
  isInside: (index: number) => boolean,
) {
  let inFinal = initiallyInFinal;
  let result = "";
  let lastFinalIndex = 0;
  let everInFinal = inFinal;
  let lineEnd = -1;
  let trace = false;

  for (const match of findFinalTagMatches(processed)) {
    const idx = match.index;
    if (isInside(idx)) {
      continue;
    }
    const isClose = match.isClose;
    const isSelfClosing = match.isSelfClosing;

    if (inFinal && (isSelfClosing || isClose)) {
      result += processed.slice(lastFinalIndex, idx);
      inFinal = false;
    } else if (!inFinal && (isSelfClosing || !isClose)) {
      if (idx >= lineEnd) {
        const start = processed.lastIndexOf("\n", idx) + 1;
        const end = processed.indexOf("\n", idx);
        lineEnd = end < 0 ? processed.length : end;
        trace = INTERNAL_TRACE_LINE_RE.test(processed.slice(start, lineEnd).trim());
      }
      if (trace) {
        continue;
      }
      inFinal = true;
      everInFinal = true;
    } else {
      continue;
    }
    lastFinalIndex = idx + match.text.length;
  }

  if (inFinal) {
    result += processed.slice(lastFinalIndex);
  }
  return { result, inFinal, everInFinal };
}

export function visibleFinalText(text: string, enforceFinalTag: boolean): string {
  if (!enforceFinalTag) {
    return stripFinalTags(text);
  }
  const spans = findMarkdownCodeSpans(text);
  const { result } = selectFinalText(text, false, (index) => isInsideCode(index, spans));
  return stripFinalTags(result);
}

export function stripFinalTags(
  text: string,
  options?: {
    contentStart: number;
    codeRegions: () => ReturnType<typeof findCodeRegions>;
  },
): string {
  const matches = findFinalTagMatches(text).filter(
    (match) => match.index >= (options?.contentStart ?? 0),
  );
  if (matches.length === 0) {
    return text;
  }
  const codeRegions = options?.codeRegions() ?? findCodeRegions(text);
  let codeIndex = 0;
  let output = "";
  let lastIndex = 0;
  for (const match of matches) {
    let codeRegion = codeRegions[codeIndex];
    while (codeRegion && codeRegion.end <= match.index) {
      codeIndex += 1;
      codeRegion = codeRegions[codeIndex];
    }
    if (codeRegion && codeRegion.start <= match.index) {
      continue;
    }
    output += text.slice(lastIndex, match.index);
    lastIndex = match.index + match.text.length;
  }
  output += text.slice(lastIndex);
  return output;
}
