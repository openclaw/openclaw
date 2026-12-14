import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  htmlToMarkdown,
  sanitizeHtml,
  stripInvisibleUnicode,
  type WebContentExtractionRequest,
  type WebContentExtractionResult,
} from "openclaw/plugin-sdk/web-content-extractor";

const READABILITY_MAX_HTML_CHARS = 1_000_000;
const READABILITY_MAX_ESTIMATED_NESTING_DEPTH = 3_000;
const HTML_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const loadReadabilityDeps = createLazyRuntimeModule(() =>
  Promise.all([import("@mozilla/readability"), import("linkedom/worker")]),
);

function exceedsEstimatedHtmlNestingDepth(html: string, maxDepth: number): boolean {
  let depth = 0;
  const len = html.length;
  for (let i = html.indexOf("<"); i >= 0; i = html.indexOf("<", i + 1)) {
    const next = html.charCodeAt(i + 1);
    if (next === 33 || next === 63) {
      continue;
    }

    let j = i + 1;
    let closing = false;
    if (html.charCodeAt(j) === 47) {
      closing = true;
      j += 1;
    }

    while (j < len && html.charCodeAt(j) <= 32) {
      j += 1;
    }

    const nameStart = j;
    while (j < len) {
      const c = html.charCodeAt(j);
      const isNameChar =
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 58 ||
        c === 45;
      if (!isNameChar) {
        break;
      }
      j += 1;
    }

    if (j === nameStart) {
      continue;
    }

    if (closing) {
      if (depth > 0) {
        depth -= 1;
      }
      continue;
    }
    const tagName = html.slice(nameStart, j).toLowerCase();
    if (HTML_VOID_TAGS.has(tagName)) {
      continue;
    }

    let selfClosing = false;
    for (let k = j; k < len && k < j + 200; k++) {
      const c = html.charCodeAt(k);
      if (c === 62) {
        selfClosing = html.charCodeAt(k - 1) === 47;
        break;
      }
    }
    if (selfClosing) {
      continue;
    }

    depth += 1;
    if (depth > maxDepth) {
      return true;
    }
  }
  return false;
}

function resolveDocumentBase(document: Document, pageUrl: string): void {
  const base = document.querySelector("base[href]");
  const href = base ? URL.parse(base.getAttribute("href") ?? "", pageUrl)?.href : undefined;
  for (const element of document.querySelectorAll("base")) {
    if (element === base && href) {
      element.setAttribute("href", href);
    } else {
      element.remove();
    }
  }
}

const HEADING_SELECTOR = "h1, h2, h3, h4, h5, h6";
const LISTING_MIN_ENTRIES = 3;
const LISTING_MAX_ENTRY_DEPTH = 4;
const LISTING_MIN_PLAIN_TEXT_CHARS = 3;
// A modifier of 1 turns off Readability's two link-density removals (link density is at
// most 1). Readability 0.6.0 reads the option, but its index.d.ts lists it only after
// 0.6.0; a variable, unlike an object literal, may carry the extra key past the type, and
// the default `debug` value gives the weak options type a key in common.
const LISTING_READABILITY_OPTIONS = { debug: false, linkDensityModifier: 1 };

function normalizedTextLength(node: Node): number {
  return (node.textContent ?? "").replace(/\s+/g, " ").trim().length;
}

function linkedTextLength(node: Element): number {
  let total = 0;
  for (const anchor of node.querySelectorAll("a")) {
    total += normalizedTextLength(anchor);
  }
  return total;
}

// The smallest block around a heading that is wholly link text and that also has
// plain text of its own (showtimes, a price, a date): one entry of a listing.
function findListingEntry(heading: Element): Element | null {
  const headingText = normalizedTextLength(heading);
  const linked = heading.closest("a") ? headingText : linkedTextLength(heading);
  if (headingText === 0 || linked < headingText) {
    return null;
  }
  let entry = heading.parentElement;
  for (let depth = 0; entry && depth < LISTING_MAX_ENTRY_DEPTH; depth += 1) {
    const tag = entry.tagName.toLowerCase();
    if (tag === "body" || tag === "html" || !entry.parentElement) {
      return null;
    }
    const plain = normalizedTextLength(entry) - linkedTextLength(entry);
    if (plain >= LISTING_MIN_PLAIN_TEXT_CHARS) {
      return entry;
    }
    entry = entry.parentElement;
  }
  return null;
}

// True when a page lists several sibling entries of the same shape, each with a
// fully linked heading and plain text under it. Only then is the link-density
// cleanup relaxed, so an ordinary article keeps it and drops a linked promo card.
function hasLinkedListingEntries(document: Document): boolean {
  const counts = new Map<Element, Map<string, Set<Element>>>();
  for (const heading of document.querySelectorAll(HEADING_SELECTOR)) {
    const entry = findListingEntry(heading);
    const parent = entry?.parentElement;
    if (!entry || !parent) {
      continue;
    }
    const shape = `${entry.tagName}.${entry.getAttribute("class") ?? ""}`;
    const byShape = counts.get(parent) ?? new Map<string, Set<Element>>();
    const entries = byShape.get(shape) ?? new Set<Element>();
    entries.add(entry);
    byShape.set(shape, entries);
    counts.set(parent, byShape);
    if (entries.size >= LISTING_MIN_ENTRIES) {
      return true;
    }
  }
  return false;
}

export async function extractReadabilityContent(
  request: WebContentExtractionRequest,
): Promise<WebContentExtractionResult | null> {
  const cleanHtml = await sanitizeHtml(request.html);
  if (
    cleanHtml.length > READABILITY_MAX_HTML_CHARS ||
    exceedsEstimatedHtmlNestingDepth(cleanHtml, READABILITY_MAX_ESTIMATED_NESTING_DEPTH)
  ) {
    return null;
  }
  try {
    const [{ Readability }, { parseHTML }] = await loadReadabilityDeps();
    const { document } = parseHTML(cleanHtml, { location: { href: request.url } });
    resolveDocumentBase(document, request.url);
    const reader = new Readability(
      document,
      hasLinkedListingEntries(document) ? LISTING_READABILITY_OPTIONS : {},
    );
    const parsed = reader.parse();
    if (!parsed) {
      return null;
    }
    const title = parsed.title || undefined;
    const rendered = htmlToMarkdown(parsed.content ?? "", { extractMode: request.extractMode });
    const text = stripInvisibleUnicode(rendered.text);
    return text ? { text, title: title ?? rendered.title } : null;
  } catch {
    return null;
  }
}
