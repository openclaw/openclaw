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

const LINK_DENSITY_METHOD = "_getLinkDensity";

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

function isFullyLinkedHeading(heading: Element): boolean {
  const headingText = normalizedTextLength(heading);
  const linked = heading.closest("a") ? headingText : linkedTextLength(heading);
  return headingText > 0 && linked >= headingText;
}

function hasPlainText(element: Element): boolean {
  const plain = normalizedTextLength(element) - linkedTextLength(element);
  return plain >= LISTING_MIN_PLAIN_TEXT_CHARS;
}

// Readability counts a link whose href is only a fragment at this weight (its REGEXPS.hashUrl).
const HASH_LINK_PATTERN = /^#.+/;
const HASH_LINK_WEIGHT = 0.3;

// The rows of a listing: 3+ same-shape siblings that each carry plain text and a fully linked heading.
function findListingRows(document: Document): Set<Element> {
  const entriesByContainer = new Map<Element, Map<string, Set<Element>>>();
  for (const heading of document.querySelectorAll(HEADING_SELECTOR)) {
    if (!isFullyLinkedHeading(heading)) {
      continue;
    }
    let entry = heading.parentElement;
    for (let depth = 0; entry && depth < LISTING_MAX_ENTRY_DEPTH; depth += 1) {
      const container = entry.parentElement;
      const tag = entry.tagName.toLowerCase();
      if (!container || tag === "body" || tag === "html") {
        break;
      }
      if (hasPlainText(entry)) {
        const shape = `${entry.tagName}.${entry.getAttribute("class") ?? ""}`;
        const byShape = entriesByContainer.get(container) ?? new Map<string, Set<Element>>();
        const entries = byShape.get(shape) ?? new Set<Element>();
        entries.add(entry);
        byShape.set(shape, entries);
        entriesByContainer.set(container, byShape);
      }
      entry = container;
    }
  }
  const rows = new Set<Element>();
  for (const byShape of entriesByContainer.values()) {
    for (const entries of byShape.values()) {
      if (entries.size >= LISTING_MIN_ENTRIES) {
        for (const entry of entries) {
          rows.add(entry);
        }
      }
    }
  }
  return rows;
}

function isInsideRow(element: Element, rows: Set<Element>): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (rows.has(node)) {
      return true;
    }
  }
  return false;
}

// The rows' own links stop counting toward link density wherever readability measures them: a row
// and everything in it read as unlinked, and an element around rows is judged on its other links
// only, so a linked promo card beside the rows, even under the same parent, is still cleaned up.
function ignoreListingRowLinks(reader: object, rows: Set<Element>): void {
  const getLinkDensity = Reflect.get(reader, LINK_DENSITY_METHOD);
  if (typeof getLinkDensity !== "function") {
    return;
  }
  const rowLinks = new Set<Element>();
  for (const row of rows) {
    for (const anchor of row.querySelectorAll("a")) {
      rowLinks.add(anchor);
    }
  }
  Reflect.set(reader, LINK_DENSITY_METHOD, (element: Element): number => {
    if (isInsideRow(element, rows)) {
      return 0;
    }
    const density = getLinkDensity.call(reader, element) as number;
    let rowLinkLength = 0;
    for (const anchor of element.querySelectorAll("a")) {
      if (rowLinks.has(anchor)) {
        const href = anchor.getAttribute("href");
        const weight = href && HASH_LINK_PATTERN.test(href) ? HASH_LINK_WEIGHT : 1;
        rowLinkLength += normalizedTextLength(anchor) * weight;
      }
    }
    const textLength = normalizedTextLength(element);
    return rowLinkLength > 0 && textLength > 0
      ? Math.max(0, density - rowLinkLength / textLength)
      : density;
  });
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
    const reader = new Readability(document);
    const listingRows = findListingRows(document);
    if (listingRows.size > 0) {
      ignoreListingRowLinks(reader, listingRows);
    }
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
