import { findMarkdownLinkSourceSpans } from "../../../packages/markdown-core/src/link-spans.js";
import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import { ensureCustomElementDefined } from "../app/lazy-custom-element.ts";
import { i18n, t } from "../i18n/index.ts";
import { truncateText } from "../lib/format.ts";
import { markdownContentHtml, type MarkdownContent } from "../lib/markdown-content.ts";
import { parseGitHubLinkTarget } from "./github-link-target.ts";
import { createAssistantTranscriptPlainTextFallback } from "./markdown-assistant-transcript.ts";
import {
  markdownHighlightingPending,
  markdownHighlightingReady,
  renderMarkdownCodeBlock,
} from "./markdown-code-blocks.ts";
import { isHostLocalMarkdownFileHref } from "./markdown-file-links.ts";
import {
  prepareMarkdownHumanMentions,
  restoreMarkdownHumanMentions,
} from "./markdown-human-mentions.ts";
import type { MarkdownJson } from "./markdown-json.ts";
import type { MarkdownMathBudget } from "./markdown-math.ts";
import { createMarkdownParser } from "./markdown-parser.ts";
import { stripProgressCardRawContentBlocks } from "./markdown-raw-content.ts";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
  type MarkdownRenderEnv,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import {
  currentControlUiBasePath,
  isControlUiRoutePath,
  isMountedUpdatesHref,
  markdownSanitizer,
  normalizeDocsRootHref,
} from "./markdown-sanitizer.ts";
import { streamingMarkdownStableHtml } from "./markdown-streaming-state.ts";
import { isMarkdownBlockArtText, normalizeMarkdownLineBreaks } from "./markdown-text.ts";

export const MARKDOWN_CHAR_LIMIT = 140_000;
const MARKDOWN_CACHE_LIMIT = 2048;
const MARKDOWN_CACHE_TOTAL_CHARS = 8_000_000;
const MARKDOWN_CACHE_MAX_CHARS = 50_000;
type MarkdownCacheEntry = { html: string; highlighting?: boolean };
const markdownCache = new Map<string, MarkdownCacheEntry>();
let markdownCacheChars = 0;
export const HIGHLIGHTABLE_CODE_RE = /<pre><code(?! class="markdown-block-art")/u;

export function appendMarkdownTruncationNotice(truncated: {
  text: string;
  truncated: boolean;
  total: number;
}): string {
  const notice = truncated.truncated
    ? `\n\n${t("chat.markdown.truncated", {
        total: String(truncated.total),
        shown: String(truncated.text.length),
      })}`
    : "";
  return `${truncated.text}${notice}`;
}

function hasMarkdownContentName(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return Boolean(node.textContent?.trim());
  }
  if (
    !(node instanceof Element) ||
    node.getAttribute("aria-hidden")?.trim().toLowerCase() === "true"
  ) {
    return false;
  }
  if (node.matches("img[alt]")) {
    return Boolean(node.getAttribute("alt")?.trim());
  }
  if (node.matches("progress")) {
    const valueText = node.getAttribute("aria-valuetext");
    if (valueText !== null) {
      return Boolean(valueText.trim());
    }
    return (
      node.hasAttribute("value") ||
      node.hasAttribute("aria-valuenow") ||
      Boolean(node.getAttribute("aria-label")?.trim() || node.getAttribute("title")?.trim())
    );
  }
  return [...node.childNodes].some(hasMarkdownContentName);
}

function isMarkdownHostFileHref(href: string): boolean {
  // A mount like /home/ops can otherwise make this route look like a workspace file.
  return isHostLocalMarkdownFileHref(href) && !isMountedUpdatesHref(href);
}

function decorateMarkdownAnchor(node: Element): void {
  if (!(node instanceof HTMLAnchorElement)) {
    return;
  }
  const href = node.getAttribute("href");
  if (!href) {
    return;
  }

  if (isMarkdownHostFileHref(href)) {
    node.removeAttribute("href");
    return;
  }

  const normalizedHref = normalizeDocsRootHref(href);
  if (normalizedHref !== href) {
    node.setAttribute("href", normalizedHref);
  }

  try {
    const url = new URL(normalizedHref, document.baseURI);
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:") {
      node.removeAttribute("href");
      return;
    }
    const hasTitle = node.hasAttribute("title");
    const titled = node.firstElementChild ? node.querySelectorAll("[title]") : null;
    if ((hasTitle || titled?.length) && parseGitHubLinkTarget(url.href)) {
      const elements = hasTitle ? [node, ...(titled ?? [])] : [...titled!];
      for (const element of elements) {
        const title = element.getAttribute("title");
        const hasContentName = !element.matches("progress") && hasMarkdownContentName(element);
        if (title && !hasContentName && !element.getAttribute("aria-label")?.trim()) {
          element.setAttribute("aria-label", title);
        }
        element.removeAttribute("title");
      }
    }
    if (url.origin === window.location.origin && isControlUiRoutePath(url.pathname)) {
      node.removeAttribute("rel");
      node.removeAttribute("target");
      node.setAttribute("data-app-route", "");
      if (node.dataset.templatePackage) {
        const art = node.ownerDocument.createElement("openclaw-template-artwork");
        art.dataset.templatePackage = node.dataset.templatePackage;
        node.prepend(art);
        void ensureCustomElementDefined(
          art.localName,
          () => import("./template-reference-artwork.tsx"),
        ).catch(() => undefined);
      }
      return;
    }
  } catch {}

  node.setAttribute("rel", "noreferrer noopener");
  node.setAttribute("target", "_blank");
}

const markdownParser = createMarkdownParser(isMarkdownHostFileHref);

export const unescapeMarkdownText = markdownParser.utils.unescapeAll;

function skipDestinationSpace(source: string, end: number): number {
  let start = end;
  while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) {
    start--;
  }
  return start;
}

export function matchMarkdownWebLinks(source: string) {
  const spans =
    (source.includes("[") && /\][(:]/u.test(source)) || /<https?:\/\//iu.test(source)
      ? findMarkdownLinkSourceSpans(source)
      : [];
  const matches = (markdownParser.linkify.match(source) ?? [])
    .filter((match) => match.schema === "https:" || match.schema === "http:")
    .map(({ index, lastIndex, raw }) => {
      let sourceEnd = lastIndex;
      let start = skipDestinationSpace(source, index);
      if (source[start - 1] === "\n" || source[start - 1] === "\r") {
        start = skipDestinationSpace(source, start - (source.endsWith("\r\n", start) ? 2 : 1));
      }
      const angled = source[index - 1] === "<";
      const prefix = source.slice(Math.max(0, start - 2), start);
      if (
        (angled || prefix === "](" || prefix === "]:") &&
        spans.some(([from, to]) => from < index && lastIndex <= to)
      ) {
        const destination = markdownParser.helpers.parseLinkDestination(
          source,
          angled ? index - 1 : index,
          source.length,
        );
        if (destination.ok) {
          sourceEnd = angled ? destination.pos - 1 : destination.pos;
        }
      }
      return { index, lastIndex, raw, sourceEnd };
    });
  return { matches, spans };
}

export function parseMarkdownTokens(source: string, options: MarkdownRenderEnv) {
  return markdownParser.parse(source, options);
}

export function normalizeMarkdownInput(source: string): string {
  return normalizeMarkdownLineBreaks(stripUnsupportedCitationControlMarkers(source));
}

function renderMarkdownBody(
  renderInput: string,
  renderOptions: MarkdownRenderEnv & { mathBudget?: MarkdownMathBudget },
  blockArt: boolean | undefined,
  renderTokens: typeof import("./markdown-tokens.ts").renderMarkdownTokens | undefined,
  sanitizer: ReturnType<typeof markdownSanitizer>,
): { fragment: DocumentFragment } | { rendered: string | HTMLDivElement } {
  const documentMode = renderOptions.mode === "document";
  const truncated = documentMode
    ? { text: renderInput, truncated: false, total: renderInput.length }
    : truncateText(renderInput, MARKDOWN_CHAR_LIMIT);
  const input = renderOptions.progressBars
    ? stripProgressCardRawContentBlocks(appendMarkdownTruncationNotice(truncated))
    : appendMarkdownTruncationNotice(truncated);
  if (blockArt ?? isMarkdownBlockArtText(truncated.text)) {
    return { rendered: renderMarkdownCodeBlock(input, "", renderOptions, { blockArt: true }) };
  }
  if (!documentMode && truncated.text.length > MARKDOWN_PARSE_LIMIT) {
    return { rendered: toPlainTextElement(input, renderOptions) };
  }
  try {
    if (renderTokens) {
      const tokens = parseMarkdownTokens(input, renderOptions);
      const fragment = renderTokens(tokens, renderOptions, sanitizer, decorateMarkdownAnchor);
      if (fragment) {
        return { fragment };
      }
      return {
        rendered: markdownParser.renderer.render(tokens, markdownParser.options, renderOptions),
      };
    }
    return { rendered: markdownParser.render(input, renderOptions) };
  } catch (err) {
    console.warn("[markdown] md.render failed, falling back to plain text:", err);
    return { rendered: toPlainTextElement(input, renderOptions) };
  }
}

export function renderSanitizedMarkdown(
  renderInput: string,
  renderOptions: MarkdownRenderEnv & { mathBudget?: MarkdownMathBudget },
  blockArt?: boolean,
  renderTokens?: typeof import("./markdown-tokens.ts").renderMarkdownTokens,
  returnFragment = false,
): MarkdownContent {
  const sanitizer = markdownSanitizer(
    decorateMarkdownAnchor,
    renderOptions.progressBars,
    returnFragment,
  );
  const body = renderMarkdownBody(renderInput, renderOptions, blockArt, renderTokens, sanitizer);
  if ("fragment" in body) {
    const template = document.createElement("template");
    template.content.append(body.fragment);
    return { html: template.innerHTML, fragment: template.content };
  }
  if (!returnFragment) {
    return sanitizer.sanitize(body.rendered);
  }
  const template = document.createElement("template");
  template.content.append(sanitizer.sanitize(body.rendered, { RETURN_DOM_FRAGMENT: true }));
  return { html: template.innerHTML, fragment: template.content };
}

export function toSanitizedJsonHtml(json: MarkdownJson, options: MarkdownRenderOptions): string {
  return markdownSanitizer(decorateMarkdownAnchor)
    .sanitize(
      renderMarkdownCodeBlock(json.text, "json", normalizeMarkdownRenderOptions(options), {
        json,
      }).replaceAll("\r", "&#13;"),
    )
    .replaceAll("\r", "&#13;");
}

export function toSanitizedMarkdownHtml(
  markdownLocal: string,
  options: MarkdownRenderOptions = {},
): string {
  return markdownContentHtml(prepareSanitizedMarkdown(markdownLocal, options, false));
}

export function toSanitizedMarkdownContent(
  markdownLocal: string,
  options: MarkdownRenderOptions = {},
): MarkdownContent {
  return prepareSanitizedMarkdown(markdownLocal, options, true);
}

export function toSanitizedMarkdownFragment(
  markdownLocal: string,
  options: MarkdownRenderOptions = {},
  renderTokens?: typeof import("./markdown-tokens.ts").renderMarkdownTokens,
): DocumentFragment {
  const { renderInput, renderOptions } = prepareMarkdownInput(markdownLocal, options);
  if (!renderInput.trim()) {
    return document.createDocumentFragment();
  }
  if (renderInput.length <= MARKDOWN_CACHE_MAX_CHARS) {
    const cached = markdownCache.get(`${markdownRenderKey(renderOptions)}\0${renderInput}`);
    if (
      cached &&
      (cached.highlighting === undefined || cached.highlighting === markdownHighlightingReady())
    ) {
      const template = document.createElement("template");
      template.innerHTML = cached.html;
      return template.content;
    }
  }
  const sanitizer = markdownSanitizer(decorateMarkdownAnchor, renderOptions.progressBars, true);
  const body = renderMarkdownBody(renderInput, renderOptions, undefined, renderTokens, sanitizer);
  return "fragment" in body
    ? body.fragment
    : sanitizer.sanitize(body.rendered, { RETURN_DOM_FRAGMENT: true });
}

function prepareMarkdownInput(markdownLocal: string, options: MarkdownRenderOptions) {
  const renderOptions = normalizeMarkdownRenderOptions(options);
  const prepared =
    renderOptions.mode === "document" || markdownLocal.length <= MARKDOWN_PARSE_LIMIT
      ? prepareMarkdownHumanMentions(
          markdownLocal,
          renderOptions.humanMentions,
          markdownParser.utils.normalizeReference,
        )
      : { source: markdownLocal, tokens: [] };
  renderOptions.humanMentionTokens = prepared.tokens;
  return { renderInput: normalizeMarkdownInput(prepared.source), renderOptions };
}

function prepareSanitizedMarkdown(
  markdownLocal: string,
  options: MarkdownRenderOptions,
  returnFragment: boolean,
): MarkdownContent {
  const { renderInput, renderOptions } = prepareMarkdownInput(markdownLocal, options);
  if (!renderInput.trim()) {
    return "";
  }
  if (renderInput.length > MARKDOWN_CACHE_MAX_CHARS) {
    return renderSanitizedMarkdown(
      renderInput,
      renderOptions,
      undefined,
      undefined,
      returnFragment,
    );
  }
  const cacheKey = `${markdownRenderKey(renderOptions)}\0${renderInput}`;
  let cached = markdownCache.get(cacheKey);
  if (
    !cached ||
    (cached.highlighting !== undefined && cached.highlighting !== markdownHighlightingReady())
  ) {
    cached = { html: markdownContentHtml(renderSanitizedMarkdown(renderInput, renderOptions)) };
    if (HIGHLIGHTABLE_CODE_RE.test(cached.html)) {
      cached.highlighting = markdownHighlightingReady();
    }
  }
  const previous = markdownCache.get(cacheKey);
  if (previous) {
    markdownCacheChars -= cacheKey.length + previous.html.length;
    markdownCache.delete(cacheKey);
  }
  markdownCache.set(cacheKey, cached);
  markdownCacheChars += cacheKey.length + cached.html.length;
  while (
    markdownCache.size > MARKDOWN_CACHE_LIMIT ||
    markdownCacheChars > MARKDOWN_CACHE_TOTAL_CHARS
  ) {
    const [key, entry] = markdownCache.entries().next().value!;
    markdownCacheChars -= key.length + entry.html.length;
    markdownCache.delete(key);
  }
  return cached.html;
}

export function markdownRenderKey(options: MarkdownRenderEnv): string {
  return `${i18n.getLocale()}\0${currentControlUiBasePath()}\0${options.assistantTranscriptRoleHeaders}\0${options.codeBlockChrome}\0${options.codeBlockInteraction}\0${options.fileLinks}\0${options.documentFileLinks}\0${options.interactiveImages}\0${options.linkFavicons}\0${options.progressBars}\0${options.relativeLinks}\0${options.mode}\0${options.remoteImages}\0${options.sessionLinks}\0${options.tableInteractions}\0${JSON.stringify(options.humanMentionTokens ?? [])}\0${JSON.stringify(options.skillReferences)}`;
}

function toPlainTextElement(value: string, options: MarkdownRenderEnv): HTMLDivElement {
  return createAssistantTranscriptPlainTextFallback(
    restoreMarkdownHumanMentions(normalizeMarkdownLineBreaks(value), options.humanMentionTokens),
    options.assistantTranscriptRoleHeaders,
  );
}

export function partitionMarkdownHtml(html: string, streamKey?: string): [string, string] {
  if (!HIGHLIGHTABLE_CODE_RE.test(html) || !markdownHighlightingPending()) {
    return [html, ""];
  }
  const previous = streamingMarkdownStableHtml(streamKey);
  const stable = html.startsWith(previous) ? previous : "";
  return [stable, html.slice(stable.length)];
}
