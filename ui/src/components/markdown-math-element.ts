// Share settled failures as well, so multiple leaves do not start retry storms.
let runtime: ReturnType<typeof loadMath> | undefined;
const renderedSources = new WeakMap<Node, { source: string; literal: string }>();

async function loadMath() {
  try {
    return (await import("./markdown-math.runtime.ts")).typesetMarkdownMath;
  } catch {
    return null;
  }
}

export function getRenderedMarkdownMathSource(node: Node | null) {
  return node ? renderedSources.get(node) : undefined;
}

/** Read prose and original equation literals in alternating parts. */
export function selectedMathParts(range: Range, readText = (part: Range) => part.toString()) {
  const parts: string[] = [];
  const part = range.cloneRange();
  let previousDisplay = false;
  const ancestor = range.commonAncestorContainer;
  const root = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  const enclosing = root?.closest("openclaw-markdown-math");
  const leaves = enclosing
    ? [enclosing]
    : (root ?? document).getElementsByTagName("openclaw-markdown-math");
  for (const leaf of leaves) {
    const math = getRenderedMarkdownMathSource(leaf);
    if (math && range.intersectsNode(leaf)) {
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

export function selectedMathHtml(range: Range) {
  const container = document.createElement("div");
  const ancestor = range.commonAncestorContainer;
  const root = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  const link = root?.closest("a[href]");
  const content = link ? container.appendChild(document.createElement("a")) : container;
  if (link) {
    content.setAttribute("href", link.getAttribute("href") ?? "");
  }
  const enclosingMath = getRenderedMarkdownMathSource(
    root?.closest("openclaw-markdown-math") ?? null,
  );
  if (enclosingMath) {
    content.textContent = enclosingMath.literal;
    return container.innerHTML;
  }
  content.append(range.cloneContents());
  const clones = [...content.getElementsByTagName("openclaw-markdown-math")];
  const leaves = [...(root ?? document).getElementsByTagName("openclaw-markdown-math")].filter(
    (leaf) => range.intersectsNode(leaf),
  );
  for (const [index, clone] of clones.entries()) {
    const math = getRenderedMarkdownMathSource(leaves[index] ?? null);
    if (math) {
      clone.replaceWith(math.literal);
    }
  }
  return container.innerHTML;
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
  source: { source: string; literal: string },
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
        void (runtime ??= loadMath()).then((typesetMarkdownMath) => {
          if (generation === this.generation) {
            typesetMarkdownMath?.(this, literal, displayMode);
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
