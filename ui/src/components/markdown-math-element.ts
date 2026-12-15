import { notifyListeners, registerListener } from "../../../src/shared/listeners.js";

let runtime: ReturnType<typeof loadMath> | undefined;
let loadedRuntime:
  | Pick<typeof import("./markdown-math.runtime.ts"), "getMarkdownMathText" | "typesetMarkdownMath">
  | undefined;
const readyListeners = new Set<() => void>();
type RenderedMathSource = { source: string; literal: string; text: (following?: string) => string };
const renderedSources = new WeakMap<Node, RenderedMathSource>();
let colorStyle: CSSStyleDeclaration | undefined;

export function markdownMathRootSeparator(
  root: Element | null,
  radicand = "",
  followedByDigit = false,
): string {
  if (!/\p{N}$/u.test(radicand)) {
    return "";
  }
  let node: Node | null = root;
  while (node) {
    const next: ChildNode | null = node.nextSibling;
    if (!next) {
      node = node.parentElement?.localName === "mstyle" ? node.parentElement : null;
    } else if (
      next instanceof Element &&
      (next.localName === "mphantom" ||
        isTransparentMarkdownMathColor(
          next instanceof HTMLElement ? next.style.color : next.getAttribute("mathcolor"),
        ))
    ) {
      node = next;
    } else {
      return /^\p{N}/u.test(next.textContent ?? "") ? " " : "";
    }
  }
  return followedByDigit ? " " : "";
}

export function isTransparentMarkdownMathColor(color: string | null): boolean {
  if (!color) {
    return false;
  }
  const style = (colorStyle ??= document.createElement("span").style);
  style.color = "";
  style.color = color;
  return style.color === "transparent" || /^rgba\([^)]*,\s*0\)$/u.test(style.color);
}

async function loadMath() {
  try {
    const { getMarkdownMathText, typesetMarkdownMath } = await import("./markdown-math.runtime.ts");
    loadedRuntime = { getMarkdownMathText, typesetMarkdownMath };
    notifyListeners(readyListeners, undefined);
    readyListeners.clear();
    return loadedRuntime;
  } catch {
    return null;
  }
}

export const getLoadedMarkdownMath = () => loadedRuntime;
export const loadMarkdownMath = () => (runtime ??= loadMath());
export const subscribeMarkdownMathReady = (listener: () => void) =>
  registerListener(readyListeners, listener);

export function getRenderedMarkdownMathSource(node: Node | null) {
  return node ? renderedSources.get(node) : undefined;
}

function selectedMathElements(range: Range) {
  const ancestor = range.commonAncestorContainer;
  const root = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  const enclosing = root?.closest("openclaw-markdown-math");
  const leaves = enclosing
    ? [enclosing]
    : (root ?? document).getElementsByTagName("openclaw-markdown-math");
  return Array.from(leaves).filter((leaf) => range.intersectsNode(leaf));
}

export function selectedMathHtml(range: Range, text: string) {
  const html = document.createElement("div");
  html.append(range.cloneContents());
  const copies = Array.from(html.getElementsByTagName("openclaw-markdown-math"));
  if (copies.length === 0) {
    html.textContent = text;
  } else {
    const originals = selectedMathElements(range);
    copies.forEach((copy, index) => {
      const source = getRenderedMarkdownMathSource(originals[index] ?? null);
      if (source) {
        copy.textContent = source.literal;
      }
    });
  }
  const ancestor = range.commonAncestorContainer;
  const root = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  const link = root?.closest("a");
  if (link) {
    const copy = link.cloneNode(false);
    while (html.firstChild) {
      copy.appendChild(html.firstChild);
    }
    html.append(copy);
  }
  for (const anchor of html.getElementsByTagName("a")) {
    anchor.setAttribute("href", anchor.href);
  }
  return html.innerHTML;
}

export function selectedMathParts(range: Range, readText = (part: Range) => part.toString()) {
  const parts: string[] = [];
  const part = range.cloneRange();
  let previousDisplay = false;
  for (const leaf of selectedMathElements(range)) {
    const math = getRenderedMarkdownMathSource(leaf);
    if (math) {
      part.setEndBefore(leaf);
      const text = readText(part);
      parts.push(previousDisplay && !text.startsWith("\n") ? `\n${text}` : text, math.literal);
      previousDisplay = leaf.getAttribute("data-display") === "true";
      part.setStartAfter(leaf);
    }
  }
  if (parts.length) {
    part.setEnd(range.endContainer, range.endOffset);
    const text = readText(part);
    parts.push(previousDisplay && text && !text.startsWith("\n") ? `\n${text}` : text);
    return parts;
  }
  return undefined;
}

export function selectedRenderedMathParts(selection: Selection) {
  if (selection.rangeCount !== 1) {
    return undefined;
  }
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  const parts = selectedMathParts(selection.getRangeAt(0), (part) => {
    selection.removeAllRanges();
    selection.addRange(part);
    return selection.toString();
  });
  if (parts && anchorNode && focusNode) {
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
  return parts;
}

export function rememberRenderedMarkdownMathSource(node: Node, source: RenderedMathSource): void {
  renderedSources.set(node, source);
}

function defineMarkdownMathElement(): void {
  if (typeof customElements === "undefined" || customElements.get("openclaw-markdown-math")) {
    return;
  }

  class MarkdownMathElement extends HTMLElement {
    private generation = 0;

    connectedCallback(): void {
      if (renderedSources.has(this)) {
        return;
      }
      const generation = ++this.generation;
      queueMicrotask(() => {
        if (!this.isConnected || generation !== this.generation) {
          return;
        }
        const literal = this.textContent ?? "";
        if (literal.length <= 4) {
          return;
        }
        const displayMode = this.dataset.display === "true";
        void loadMarkdownMath().then((math) => {
          if (generation === this.generation) {
            math?.typesetMarkdownMath(this, literal, displayMode);
          }
        });
      });
    }

    disconnectedCallback(): void {
      this.generation += 1;
    }
  }

  customElements.define("openclaw-markdown-math", MarkdownMathElement);
}

defineMarkdownMathElement();
