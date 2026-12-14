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

function findListingContainers(document: Document): Set<Element> {
  const entriesByContainer = new Map<Element, Map<string, Set<Element>>>();
  const containers = new Set<Element>();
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
        if (entries.size >= LISTING_MIN_ENTRIES) {
          containers.add(container);
        }
      }
      entry = container;
    }
  }
  return containers;
}

function isInsideListing(element: Element, containers: Set<Element>): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (containers.has(node)) {
      return true;
    }
  }
  return false;
}

function ignoreListingLinkDensity(reader: object, containers: Set<Element>): void {
  const getLinkDensity = Reflect.get(reader, LINK_DENSITY_METHOD);
  if (typeof getLinkDensity !== "function") {
    return;
  }
  Reflect.set(reader, LINK_DENSITY_METHOD, (element: Element): number =>
    isInsideListing(element, containers) ? 0 : (getLinkDensity.call(reader, element) as number),
  );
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
    const listingContainers = findListingContainers(document);
    if (listingContainers.size > 0) {
      ignoreListingLinkDensity(reader, listingContainers);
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
