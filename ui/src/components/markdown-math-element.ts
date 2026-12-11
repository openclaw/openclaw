import { notifyListeners, registerListener } from "../../../src/shared/listeners.js";

// Share settled failures as well, so multiple leaves do not start retry storms.
let runtime: ReturnType<typeof loadMath> | undefined;
let loadedRuntime: typeof import("./markdown-math.runtime.ts") | undefined;
const readyListeners = new Set<() => void>();
const renderedSources = new WeakMap<Node, { source: string; literal: string; text: string }>();

async function loadMath() {
  try {
    const { getMarkdownMathText, renderMarkdownMath, typesetMarkdownMath } =
      await import("./markdown-math.runtime.ts");
    loadedRuntime = { getMarkdownMathText, renderMarkdownMath, typesetMarkdownMath };
    notifyListeners(readyListeners, undefined);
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

/** Read prose and original equation literals in alternating parts. */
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
    // An isolated trailing range omits the display equation's block separator.
    parts.push(previousDisplay && text && !text.startsWith("\n") ? `\n${text}` : text);
    return parts;
  }
  return undefined;
}

/** Read prose with the browser's rendered spacing and leave the selection in place. */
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

export function rememberRenderedMarkdownMathSource(
  node: Node,
  source: { source: string; literal: string; text: string },
): void {
  renderedSources.set(node, source);
}

// Markdown parsing also runs without a DOM (Node tests, non-browser callers); the
// leaf element exists only where custom elements do, and parsed output stays
// readable source text until a connected leaf upgrades it.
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
      // Parser/DOM insertion can connect a leaf before its text children arrive.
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
