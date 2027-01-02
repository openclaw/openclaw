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

function selectedMathElements(range: Range) {
  const ancestor = range.commonAncestorContainer;
  const root = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  const enclosing = root?.closest("openclaw-markdown-math");
  const leaves = enclosing
    ? [enclosing]
    : (root ?? document).getElementsByTagName("openclaw-markdown-math");
  return Array.from(leaves).filter((leaf) => range.intersectsNode(leaf));
}

function preserveListStart(range: Range, list: HTMLOListElement, copy: HTMLOListElement) {
  const items = Array.from(list.children).filter(
    (child): child is HTMLLIElement => child instanceof HTMLLIElement,
  );
  let number = list.hasAttribute("start") ? list.start : list.reversed ? items.length : 1;
  for (const item of items) {
    if (item.hasAttribute("value")) {
      number = item.value;
    }
    if (range.intersectsNode(item)) {
      copy.start = number;
      return;
    }
    number += list.reversed ? -1 : 1;
  }
}

export function selectedMathHtml(range: Range, text: string) {
  const html = document.createElement("div");
  html.append(range.cloneContents());
  const copies = Array.from(html.getElementsByTagName("openclaw-markdown-math"));
  const originals = selectedMathElements(range);
  copies.forEach((copy, index) => {
    const source = getRenderedMarkdownMathSource(originals[index] ?? null);
    if (source) {
      copy.textContent = source.literal;
    }
  });
  const ancestor = range.commonAncestorContainer;
  const root = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  // A range ending outside its starting list already contains a partial list.
  // Match the cloned lists before filtering out any hidden descendants.
  const lists = html.getElementsByTagName("ol");
  if (root && lists.length) {
    const originalLists = Array.from(root.getElementsByTagName("ol")).filter((list) =>
      range.intersectsNode(list),
    );
    for (const [index, list] of originalLists.entries()) {
      const copy = lists[index];
      if (copy) {
        preserveListStart(range, list, copy);
      }
    }
  }
  for (const element of Array.from(html.getElementsByTagName("*"))) {
    if (element.matches("[inert], [hidden]")) {
      element.remove();
      continue;
    }
    if (element instanceof HTMLDetailsElement && !element.open) {
      const summary = Array.from(element.children).find((child) => child.tagName === "SUMMARY");
      element.replaceChildren(...(summary ? [summary] : []));
    }
    if (
      element instanceof HTMLInputElement &&
      element.matches(".task-list-item-checkbox[type=checkbox]:disabled")
    ) {
      element.replaceWith(element.checked ? "[x]" : "[ ]");
      continue;
    }
    if (element.matches(".code-block-header, .markdown-table__actions, button, input")) {
      element.remove();
    }
  }
  for (const wrapper of html.getElementsByClassName("code-block-wrapper--json")) {
    const hidden = wrapper.classList.contains("is-json-raw")
      ? "code-block-json-tree"
      : "code-block-viewport";
    wrapper.getElementsByClassName(hidden)[0]?.remove();
  }
  if (copies.length === 0 && originals.length > 0) {
    html.textContent = text;
  }
  for (
    let parent = root;
    parent && !parent.classList.contains("chat-text");
    parent = parent.parentElement
  ) {
    if (
      parent.matches(
        "a, strong, em, code, pre, s, del, h1, h2, h3, h4, h5, h6, table, thead, tbody, tfoot, tr, th, td, ol, ul, li",
      )
    ) {
      const copy = parent.cloneNode(false);
      if (parent instanceof HTMLOListElement && copy instanceof HTMLOListElement) {
        preserveListStart(range, parent, copy);
      }
      [...html.childNodes].forEach((child) => copy.appendChild(child));
      html.append(copy);
    }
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
    if (leaf.closest("[inert], [hidden]")) {
      continue;
    }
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

export function rememberRenderedMarkdownMathSource(
  node: Node,
  source: { source: string; literal: string },
): void {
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
