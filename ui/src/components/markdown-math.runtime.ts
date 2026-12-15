import DOMPurify from "dompurify";
import { renderToString } from "katex";
import { LruCache } from "../../../src/infra/lru-cache.ts";
import {
  isTransparentMarkdownMathColor,
  joinsMathDigits,
  rememberRenderedMarkdownMathSource,
} from "./markdown-math-element.ts";
import { markdownMathSanitizer } from "./markdown-math-sanitizer.ts";
import mathStyles from "katex/dist/katex.min.css?raw";

const mathFonts = import.meta.glob<string>("/node_modules/katex/dist/fonts/*.woff2", {
  eager: true,
  import: "default",
  query: "?inline",
});

const mathLayout = `
/* Keep KaTeX's line breaks between groups and its text baseline inside each viewport. */
.markdown-math-inline-group {
  display: inline-grid;
}
openclaw-markdown-math[data-display="true"] {
  display: block;
}
.markdown-math-inline-group,
openclaw-markdown-math[data-display="true"] {
  max-width: 100%;
  overflow: auto hidden;
  /* KaTeX lays math out left to right; keep the scroll origin and edge fades aligned. */
  direction: ltr;
}
openclaw-markdown-math[data-display="true"] > .katex-display {
  width: max-content;
  min-width: 100%;
}
/* Like Markdown tables, fade the clipped edges of an overflowing equation. Equations
   that fit have no scroll range, so the timeline stays inactive and nothing is masked;
   engines without scroll timelines keep their native scrollbar. */
@supports (animation-timeline: scroll()) {
  openclaw-markdown-math[data-display="true"] {
    animation: openclaw-math-overflow linear both;
    animation-timeline: scroll(self inline);
  }
  /* The mask would also clip the outside focus ring, so keyboard focus drops the fade. */
  openclaw-markdown-math[data-display="true"]:focus-visible {
    animation: none;
  }
}
@keyframes openclaw-math-overflow {
  0%, 1% { mask-image: linear-gradient(to right, black calc(100% - 28px), transparent); }
  2%, 98% {
    mask-image: linear-gradient(to right, transparent, black 28px, black calc(100% - 28px), transparent);
  }
  99%, 100% { mask-image: linear-gradient(to right, transparent, black 28px); }
}
`;

let stylesheet: CSSStyleSheet | undefined;

function applyMarkdownMathStyles(root: Node): void {
  if (!stylesheet) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(mathStyles + mathLayout);
    const faces: FontFace[] = [];
    for (let index = sheet.cssRules.length - 1; index >= 0; index--) {
      const rule = sheet.cssRules[index];
      if (!(rule instanceof CSSFontFaceRule)) {
        continue;
      }
      const fontPath = rule.style
        .getPropertyValue("src")
        .match(/url\("?(fonts\/[^")]+\.woff2)"?\)/u)?.[1];
      const data = mathFonts[`/node_modules/katex/dist/${fontPath}`];
      if (!data) {
        throw new Error("Missing bundled KaTeX font");
      }
      faces.push(
        new FontFace(
          rule.style.getPropertyValue("font-family"),
          Uint8Array.fromBase64(data.slice(data.indexOf(",") + 1)),
          {
            style: rule.style.getPropertyValue("font-style"),
            weight: rule.style.getPropertyValue("font-weight"),
            display: "block",
          },
        ),
      );
      sheet.deleteRule(index);
    }
    for (const face of faces) {
      document.fonts.add(face);
    }
    stylesheet = sheet;
  }
  for (const target of root instanceof ShadowRoot ? [document, root] : [document]) {
    if (!target.adoptedStyleSheets.includes(stylesheet)) {
      target.adoptedStyleSheets = [...target.adoptedStyleSheets, stylesheet];
    }
  }
}

const sanitizer = DOMPurify(window);
const sanitizeOptions = {
  RETURN_DOM_FRAGMENT: true as const,
  ALLOWED_TAGS: ["span", ...markdownMathSanitizer.tags],
  ALLOWED_ATTR: [
    "class",
    "title",
    "mathcolor",
    "lspace",
    "separator",
    "stretchy",
    ...markdownMathSanitizer.attrs,
  ],
};

function renderMath(
  source: string,
  displayMode: boolean,
  output: "htmlAndMathml" | "mathml" = "htmlAndMathml",
): string {
  try {
    return renderToString(source, {
      displayMode,
      output,
      strict: "ignore",
      throwOnError: false,
      trust: false,
      maxExpand: 1000,
      maxSize: 10,
    }).replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/gu, "");
  } catch {
    return "";
  }
}

const mathTexts = new LruCache<{ key: string; text: string }>(2048, {
  maxBytes: 1_000_000,
  sizeOf: ({ key, text }) => (key.length + text.length) * 2,
});

export function renderMarkdownMath(source: string, displayMode: boolean): DocumentFragment {
  return sanitizer.sanitize(renderMath(source, displayMode), sanitizeOptions);
}

export function getMarkdownMathText(
  source: string,
  displayMode: boolean,
  following = "",
  fragment?: ParentNode,
): string {
  const followedByDigit = /^\p{N}/u.test(following);
  const key = `${Number(displayMode)}${Number(followedByDigit)}${source}`;
  const cached = mathTexts.get(key);
  if (cached) {
    return cached.text;
  }
  const katex = displayMode
    ? fragment?.firstElementChild?.firstElementChild
    : fragment?.firstElementChild;
  const mathml = fragment
    ? katex?.firstElementChild
    : sanitizer.sanitize(renderMath(source, displayMode, "mathml"), sanitizeOptions)
        .firstElementChild;
  const text = readMarkdownMathText(mathml, following) ?? source;
  mathTexts.set(key, { key, text });
  return text;
}

function isMathDelimiter(node: Element): boolean {
  return (
    node.getAttribute("fence") === "true" ||
    (node.getAttribute("stretchy") === "false" && !node.hasAttribute("lspace"))
  );
}

function previousMathSibling(node: Element): Element | null {
  let current = node;
  while (!current.previousElementSibling && current.parentElement?.localName === "mstyle") {
    current = current.parentElement;
  }
  return current.previousElementSibling;
}

function readMarkdownMathText(mathml: Element | null | undefined, following: string) {
  if (mathml?.firstElementChild?.localName !== "math") {
    return undefined;
  }
  const read = (node: Node, inheritedHidden: boolean, after: string): string => {
    if (node instanceof Text) {
      return inheritedHidden ? " " : node.data;
    }
    if (!(node instanceof Element)) {
      return "";
    }
    if (node.localName === "mphantom") {
      const width = node.parentElement?.getAttribute("width");
      return node.hasChildNodes() && Number.parseFloat(width ?? "") !== 0 ? " " : "";
    }
    const color = node.getAttribute("mathcolor");
    const hidden = color ? isTransparentMarkdownMathColor(color) : inheritedHidden;
    if (node.localName === "mspace") {
      return Number.parseFloat(node.getAttribute("width") ?? "") > 0 ? " " : "";
    }
    const separator = /^(?:mfrac|mroot|mtable|msubsup|munder|mover|munderover)$/u.test(
      node.localName,
    )
      ? "￼"
      : /^(?:msub|msup|mtr)$/u.test(node.localName)
        ? " "
        : "";
    const parts: string[] = [];
    let next = separator || after;
    for (let child = node.lastChild; child; child = child.previousSibling) {
      const part = read(child, hidden, next);
      parts.push(part);
      next = separator || part || next;
    }
    parts.reverse();
    if (!hidden && (node.localName === "mroot" || node.localName === "msqrt")) {
      const indexed = node.localName === "mroot";
      const degree = indexed ? `${separator}${parts[1]}${separator}` : "";
      const radicand = indexed ? parts[0] : parts.join("");
      const gap = joinsMathDigits(radicand, after) ? " " : "";
      return `${degree}√${radicand}${gap}`;
    }
    const text = parts.join(separator);
    if (hidden) {
      return text;
    }
    if (node.localName === "mo" && text === "\u2061") {
      return " ";
    }
    if (separator) {
      return `${separator}${text}${separator}`;
    }
    if (node.localName !== "mo" || isMathDelimiter(node) || /^[\p{Ps}\p{Pe}|‖]+$/u.test(text)) {
      return text;
    }
    if (text === "−" || text === "+") {
      let previous = previousMathSibling(node);
      while (previous) {
        if (previous.localName === "mspace") {
          previous = previousMathSibling(previous);
        } else if (previous.localName === "mstyle") {
          previous = previous.lastElementChild ?? previousMathSibling(previous);
        } else if (/^(?:mover|munder|munderover|msub|msup|msubsup)$/u.test(previous.localName)) {
          previous = previous.firstElementChild;
        } else {
          break;
        }
      }
      if (!previous) {
        return text;
      }
      if (previous.localName === "mo") {
        const symbol = previous.textContent ?? "";
        if (
          !isMathDelimiter(previous) ||
          /^\p{Ps}$/u.test(symbol) ||
          (!previousMathSibling(previous) && /^[|‖∣∥]$/u.test(symbol))
        ) {
          return text;
        }
      }
    }
    const punctuation =
      node.getAttribute("separator") === "true" &&
      Number.parseFloat(node.getAttribute("lspace") ?? "0") <= 0;
    return `${punctuation ? "" : " "}${text} `;
  };
  return read(mathml, false, following);
}

export function typesetMarkdownMath(element: HTMLElement, literal: string, displayMode: boolean) {
  const bracketed = displayMode && literal.startsWith("\\[");
  const open = bracketed ? "\\[" : displayMode ? "$$" : "\\(";
  const close = bracketed ? "\\]" : displayMode ? "$$" : "\\)";
  if (
    !element.isConnected ||
    element.textContent !== literal ||
    (element.dataset.display === "true") !== displayMode ||
    !literal.startsWith(open) ||
    !literal.endsWith(close)
  ) {
    return;
  }
  const source = literal.slice(2, -2);
  applyMarkdownMathStyles(element.getRootNode());
  const fragment = renderMarkdownMath(source, displayMode);
  if (!fragment.childNodes.length) {
    return;
  }
  const html = fragment.firstElementChild?.lastElementChild;
  if (!displayMode && html?.classList.contains("katex-html")) {
    for (const group of Array.from(html.children)) {
      if (!group.classList.contains("katex-base")) {
        continue;
      }
      const viewport = document.createElement("span");
      viewport.className = "markdown-math-inline-group";
      group.replaceWith(viewport);
      viewport.append(group);
    }
  }
  element.replaceChildren(fragment);
  rememberRenderedMarkdownMathSource(element, {
    source,
    literal,
    text: (following) => getMarkdownMathText(source, displayMode, following, element),
  });
}
