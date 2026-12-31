import { SESSION_TITLE_TARGET_SELECTOR } from "../components/session-progress-hovercard-target.ts";
import {
  hasMarkdownContent,
  markdownContentHtml,
  type MarkdownContent,
} from "./markdown-content.ts";

export type MarkdownMediaRoot = {
  setConnected: (connected: boolean) => void;
  dispose: () => void;
};

export type MarkdownDomMedia = {
  prefix: string;
  render: (index: number, container: HTMLElement) => MarkdownMediaRoot | undefined;
};

type MarkdownSessionTitleRegistration = (target: HTMLElement, label: HTMLElement) => () => void;

type CanonicalNode = {
  prepared?: Element;
  key: string | number;
  canonical: string;
  tag?: string;
  namespace?: string;
  attributes?: [string, string][];
  children: CanonicalNode[];
  hasMedia: boolean;
  slot?: number;
  text?: string;
  opaque: boolean;
};

type DomRange = { start: Comment; end: Comment };
type RenderedNode = DomRange & {
  key: string | number;
  canonical?: string;
  tag?: string;
  attributes: [string, string][];
  children: RenderedNode[];
  element?: Element;
  content?: DomRange;
  opaque: boolean;
  releaseSessionTitles?: () => void;
};
type Fragment = DomRange & {
  html: MarkdownContent;
  prefix: string;
  parsedHtml?: MarkdownContent;
  incremental: boolean;
  canonical: CanonicalNode[];
  children: RenderedNode[];
};

function createRange(parent: ParentNode, before: Node | null = null): DomRange {
  const start = document.createComment("");
  const end = document.createComment("");
  parent.insertBefore(start, before);
  parent.insertBefore(end, before);
  return { start, end };
}

function clearRange(range: DomRange): void {
  for (let node = range.start.nextSibling; node && node !== range.end;) {
    const next = node.nextSibling;
    node.remove();
    node = next;
  }
}

function removeRange(range: DomRange): void {
  clearRange(range);
  range.start.remove();
  range.end.remove();
}

function moveRange(range: DomRange, before: Node): void {
  if (range.start === before) {
    return;
  }
  const fragment = document.createDocumentFragment();
  for (let node: Node | null = range.start; node;) {
    const next: Node | null = node.nextSibling;
    fragment.append(node);
    if (node === range.end) {
      break;
    }
    node = next;
  }
  before.parentNode!.insertBefore(fragment, before);
}

function hasParagraphContent(node: Node): boolean {
  return Array.from(node.childNodes).some((child) =>
    child.nodeType === Node.TEXT_NODE ? child.textContent?.trim() : child.nodeName !== "BR",
  );
}

function tableBody<T extends { tag?: string; children: T[] }>(
  nodes: T[],
  path?: T[],
): T | undefined {
  for (const node of nodes) {
    if (node.tag === "tbody") {
      return node;
    }
    if (node.tag === "div" || node.tag === "table") {
      const body = tableBody(node.children, path);
      if (body) {
        path?.push(node);
        return body;
      }
    }
  }
  return undefined;
}

function parseCanonical(
  html: MarkdownContent,
  prefix: string,
  incremental: boolean,
  sessionTitleSelector: string | undefined,
  previous?: CanonicalNode[],
): CanonicalNode[] {
  if (typeof html !== "string" && "table" in html) {
    return parseCanonical(html.table.full(), prefix, incremental, sessionTitleSelector, previous);
  }
  if (typeof html !== "string" && "fence" in html) {
    return parseCanonical(html.fence.full(), prefix, incremental, sessionTitleSelector, previous);
  }
  const template = document.createElement("template");
  const prepared = typeof html !== "string";
  if (prepared) {
    template.content.append(html.fragment.cloneNode(true));
  } else {
    template.innerHTML = html;
  }
  const slots = new Map<Node, number>();
  const mediaAncestors = new Set<Node>();
  if (prefix) {
    const marker = new RegExp(`${prefix}(\\d+)END`, "g");
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
    const texts: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node instanceof Text && node.data.includes(prefix)) {
        texts.push(node);
      }
    }
    for (const node of texts) {
      const fragment = document.createDocumentFragment();
      let offset = 0;
      for (const match of node.data.matchAll(marker)) {
        fragment.append(node.data.slice(offset, match.index));
        const slot = document.createComment(match[0]);
        slots.set(slot, Number(match[1]));
        fragment.append(slot);
        offset = match.index + match[0].length;
      }
      fragment.append(node.data.slice(offset));
      node.replaceWith(fragment);
    }
    for (const slot of slots.keys()) {
      const paragraph = slot.parentElement?.closest("p");
      if (!paragraph) {
        continue;
      }
      const before = paragraph.cloneNode(false);
      const range = document.createRange();
      range.setStart(paragraph, 0);
      range.setEndBefore(slot);
      before.appendChild(range.extractContents());
      if (hasParagraphContent(before)) {
        paragraph.before(before);
      }
      paragraph.before(slot);
      if (!hasParagraphContent(paragraph)) {
        paragraph.remove();
      }
    }
    for (const slot of slots.keys()) {
      for (let parent = slot.parentNode; parent; parent = parent.parentNode) {
        mediaAncestors.add(parent);
      }
    }
  }

  const children = (parent: Node & ParentNode): CanonicalNode[] => {
    const nodes = Array.from(parent.childNodes);
    const counts = new Map<string, number>();
    for (const node of nodes) {
      const key = node instanceof Element ? node.getAttribute("data-markdown-key") : null;
      if (key) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return nodes.map((node, index): CanonicalNode => {
      const key = node instanceof Element ? node.getAttribute("data-markdown-key") : null;
      const hasMedia = mediaAncestors.has(node) || slots.has(node);
      const element = node instanceof Element ? node : undefined;
      const opaque = Boolean(
        element &&
        ((!incremental && !hasMedia) ||
          (sessionTitleSelector && element.matches(sessionTitleSelector)) ||
          element.classList.contains("markdown-mermaid") ||
          element.hasAttribute("data-code-highlight") ||
          element.localName.includes("-")),
      );
      const identity = key && counts.get(key) === 1 ? key : index;
      const canonical = `${node.nodeType}:${element ? element.outerHTML : node.textContent}`;
      const retained = parent === template.content ? previous?.[index] : undefined;
      if (
        retained?.canonical === canonical &&
        retained.key === identity &&
        !hasMedia &&
        !retained.hasMedia
      ) {
        return retained;
      }
      const descriptor: CanonicalNode = {
        prepared: (prepared || !incremental) && opaque ? element : undefined,
        key: identity,
        canonical,
        tag: element?.localName,
        namespace: !opaque ? (element?.namespaceURI ?? undefined) : undefined,
        attributes:
          element && !opaque
            ? Array.from(element.attributes, ({ name, value }) => [name, value])
            : undefined,
        children: element && !opaque ? children(element) : [],
        hasMedia,
        slot: slots.get(node),
        text: node instanceof Text ? node.data : undefined,
        opaque,
      };
      if (descriptor.prepared) {
        parent.removeChild(node);
      }
      return descriptor;
    });
  };
  return children(template.content);
}

function releaseSessionTitles(node: {
  children: RenderedNode[];
  releaseSessionTitles?: () => void;
}): void {
  node.releaseSessionTitles?.();
  node.releaseSessionTitles = undefined;
  for (const child of node.children) {
    releaseSessionTitles(child);
  }
}

function clearRenderedRange(node: RenderedNode): void {
  releaseSessionTitles(node);
  clearRange(node);
}

function patchAttributes(
  element: Element,
  before: [string, string][],
  after: [string, string][],
): void {
  const previous = new Map(before);
  const next = new Map(after);
  for (const name of new Set([...previous.keys(), ...next.keys()])) {
    const oldValue = previous.get(name);
    const value = next.get(name);
    if (oldValue === value) {
      continue;
    }
    if (name === "class") {
      const oldTokens = new Set(oldValue?.split(/\s+/).filter(Boolean));
      const tokens = new Set(value?.split(/\s+/).filter(Boolean));
      const retained = [...element.classList].filter(
        (token) => !oldTokens.has(token) && !tokens.has(token),
      );
      const classes = [...tokens, ...retained].join(" ");
      if (value === undefined && !classes) {
        element.removeAttribute(name);
      } else {
        element.setAttribute(name, classes);
      }
    } else if (value === undefined) {
      element.removeAttribute(name);
    } else {
      element.setAttribute(name, value);
    }
  }
  if (before.map(([name]) => name).join("\0") !== after.map(([name]) => name).join("\0")) {
    const ordered = after.map(([name]) => [name, element.getAttribute(name)] as const);
    for (const [name] of ordered) {
      element.removeAttribute(name);
    }
    for (const [name, value] of ordered) {
      if (value !== null) {
        element.setAttribute(name, value);
      }
    }
  }
}

export class MarkdownDomReconciler {
  readonly #range: DomRange;
  #fragments: Fragment[] = [];
  #tail?: Fragment;
  #messageKey?: string;
  #source = "";
  #stableHtml = "";
  #previewText?: { node: Text; original: string; path: RenderedNode[] };
  #connected = true;
  readonly #mediaSlots = new Map<number, { element: HTMLElement; root?: MarkdownMediaRoot }>();
  #usedSlots = new Set<number>();

  readonly #registerSessionTitle?: MarkdownSessionTitleRegistration;
  readonly #sessionTitleSelector: string;

  constructor(
    container: ParentNode,
    registerSessionTitle?: MarkdownSessionTitleRegistration,
    sessionTitleSelector = SESSION_TITLE_TARGET_SELECTOR,
  ) {
    this.#registerSessionTitle = registerSessionTitle;
    this.#sessionTitleSelector = sessionTitleSelector;
    this.#range = createRange(container);
  }

  setConnected(connected: boolean): void {
    this.#connected = connected;
    for (const slot of this.#mediaSlots.values()) {
      slot.root?.setConnected(connected);
    }
  }

  canPreview(messageKey: string, source: string): boolean {
    if (
      messageKey !== this.#messageKey ||
      source.length <= this.#source.length ||
      !source.startsWith(this.#source) ||
      !this.#tail
    ) {
      return false;
    }
    if (
      /[\n\r<>&`*_~[\]()!\\|]/u.test(source.slice(this.#source.length)) ||
      /[\uE000-\uF8FF]/u.test(source)
    ) {
      return false;
    }
    if (this.#previewText) {
      return true;
    }
    const preview = this.#findPreviewText(this.#tail.children);
    return Boolean(preview && this.#source.endsWith(preview.node.data));
  }

  #findPreviewPath(nodes: RenderedNode[]): RenderedNode[] | undefined {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      const nested = this.#findPreviewPath(node.children);
      if (nested) {
        return [node, ...nested];
      }
      if (
        node.canonical?.startsWith("3:") &&
        node.start.parentElement?.closest("p,li,code,td,th,h1,h2,h3,h4,h5,h6")
      ) {
        return [node];
      }
    }
    return undefined;
  }

  #findPreviewText(nodes: RenderedNode[]) {
    const path = this.#findPreviewPath(nodes);
    const range = path?.at(-1);
    const text = range?.start.nextSibling;
    return text instanceof Text && text.nextSibling === range?.end
      ? { node: text, path: path! }
      : undefined;
  }

  preview(source: string): void {
    if (!this.#previewText) {
      const preview = this.#findPreviewText(this.#tail!.children)!;
      this.#previewText = { ...preview, original: preview.node.data };
    }
    const text = this.#previewText.original + source.slice(this.#source.length);
    if (this.#previewText.node.data !== text) {
      this.#previewText.node.data = text;
    }
  }

  #clearPreview(): void {
    if (this.#previewText) {
      for (const node of this.#previewText.path) {
        node.canonical = undefined;
      }
      const tail = this.#tail!;
      const parsed = tail.parsedHtml;
      if (!parsed || typeof parsed === "string" || !("table" in parsed) || !parsed.table.active) {
        tail.parsedHtml = undefined;
      }
      this.#previewText = undefined;
    }
  }

  update(
    messageKey: string,
    source: string,
    [stableContent, tailContent]: readonly [MarkdownContent, MarkdownContent],
    media?: MarkdownDomMedia,
  ): void {
    this.#clearPreview();
    const stableHtml = markdownContentHtml(stableContent);
    const hasTail = hasMarkdownContent(tailContent);
    if (this.#messageKey !== messageKey) {
      this.#releaseMedia();
    }
    if (
      this.#messageKey !== messageKey ||
      !source.startsWith(this.#source) ||
      (stableHtml !== this.#stableHtml && !stableHtml.startsWith(this.#stableHtml))
    ) {
      this.#reset();
    }
    if (stableHtml.length > this.#stableHtml.length) {
      const completed = this.#stableHtml
        ? stableHtml.slice(this.#stableHtml.length)
        : stableContent;
      if (this.#tail) {
        const previous = this.#tail;
        previous.html = completed;
        this.#tail = undefined;
        if (hasTail) {
          const completedNodes = parseCanonical(
            completed,
            media?.prefix ?? "",
            previous.incremental,
            this.#registerSessionTitle ? this.#sessionTitleSelector : undefined,
          );
          const remaining = previous.children.splice(completedNodes.length);
          if (remaining.length) {
            this.#tail = this.#createFragment(tailContent, true);
            this.#tail.children = remaining;
            const parent = previous.end.parentNode!;
            parent.insertBefore(this.#tail.start, remaining[0]!.start);
            parent.insertBefore(previous.end, this.#tail.start);
            for (const [index, node] of remaining.entries()) {
              if (typeof node.key === "number") {
                node.key = index;
              }
            }
            this.#fragments.push(this.#tail);
          }
        }
      } else {
        this.#fragments.push(this.#createFragment(completed, false));
      }
    }
    if (hasTail) {
      if (this.#tail) {
        this.#tail.html = tailContent;
      } else {
        this.#tail = this.#createFragment(tailContent, true);
        this.#fragments.push(this.#tail);
      }
    } else if (this.#tail) {
      releaseSessionTitles(this.#tail);
      removeRange(this.#tail);
      this.#fragments.pop();
      this.#tail = undefined;
    }
    this.#messageKey = messageKey;
    this.#source = source;
    this.#stableHtml = stableHtml;
    this.#renderFragments(media);
  }

  updateHtml(html: MarkdownContent, media?: MarkdownDomMedia, incremental = false): void {
    this.#clearPreview();
    let fragment = this.#fragments[0];
    if (!fragment || fragment.incremental !== incremental) {
      this.#reset();
      fragment = this.#createFragment(html, incremental);
      this.#fragments.push(fragment);
    }
    fragment.html = html;
    this.#renderFragments(media);
  }

  dispose(): void {
    this.#releaseMedia();
    this.#reset();
    removeRange(this.#range);
  }

  #reset(): void {
    this.#clearPreview();
    for (const fragment of this.#fragments) {
      releaseSessionTitles(fragment);
    }
    clearRange(this.#range);
    this.#fragments = [];
    this.#tail = undefined;
    this.#stableHtml = "";
  }

  #releaseMedia(): void {
    for (const slot of this.#mediaSlots.values()) {
      slot.root?.dispose();
    }
    this.#mediaSlots.clear();
  }

  #createFragment(html: MarkdownContent, incremental: boolean): Fragment {
    return {
      ...createRange(this.#range.end.parentNode!, this.#range.end),
      html,
      prefix: "",
      incremental,
      canonical: [],
      children: [],
    };
  }

  #updateTable(fragment: Fragment, selector: string | undefined): boolean {
    const before = fragment.parsedHtml;
    const after = fragment.html;
    if (
      !before ||
      typeof before === "string" ||
      !("table" in before) ||
      typeof after === "string" ||
      !("table" in after) ||
      before.table.version !== after.table.base
    ) {
      return false;
    }
    const ancestors: RenderedNode[] = [];
    const body = tableBody(fragment.children, ancestors);
    if (!body?.content) {
      return false;
    }
    const rows: CanonicalNode[] = [];
    for (const chunk of after.table.chunks) {
      const delta = tableBody(parseCanonical(chunk, "", true, selector));
      if (!delta || delta.children[0]?.text !== "\n") {
        return false;
      }
      rows.push(...delta.children.slice(1));
    }
    const offset = body.children.length - (before.table.active ? 2 : 0);
    for (const [index, row] of rows.entries()) {
      row.key = offset + index;
    }
    const range = { start: body.children[offset - 1]!.end, end: body.content.end };
    const changed = this.#reconcile(range, body.children.splice(offset), rows);
    body.children.push(...changed);
    body.canonical = undefined;
    for (const ancestor of ancestors) {
      ancestor.canonical = undefined;
    }
    fragment.canonical = [];
    fragment.parsedHtml = after;
    return true;
  }

  #updateFence(fragment: Fragment): boolean {
    const before = fragment.parsedHtml;
    const after = fragment.html;
    if (
      !before ||
      typeof before === "string" ||
      !("fence" in before) ||
      typeof after === "string" ||
      !("fence" in after) ||
      before.fence.version !== after.fence.base
    ) {
      return false;
    }
    const { fence } = after;
    const prevFence = before.fence;
    if (fence.interactive && (prevFence.hiddenLineCount === 0) !== (fence.hiddenLineCount === 0)) {
      return false;
    }
    if (fragment.children.length !== 1) {
      return false;
    }
    const root = fragment.children[0]!;
    let preNode: RenderedNode | undefined;
    let viewportNode: RenderedNode | undefined;
    let headerNode: RenderedNode | undefined;
    let expandNode: RenderedNode | undefined;
    if (root.tag === "pre") {
      preNode = root;
    } else if (root.tag === "div" && root.element) {
      for (const child of root.children) {
        if (child.key === "header") {
          headerNode = child;
        } else if (child.key === "viewport") {
          viewportNode = child;
          preNode = child.children.find((entry) => entry.tag === "pre");
        } else if (child.tag === "pre") {
          preNode = child;
        } else if (child.key === "expand") {
          expandNode = child;
        }
      }
    } else {
      return false;
    }
    const codeNode = preNode?.children.find((entry) => entry.tag === "code");
    if (!codeNode || codeNode.children.length !== 1) {
      return false;
    }
    const textRange = codeNode.children[0]!;
    const textNode = textRange.start.nextSibling;
    if (!(textNode instanceof Text) || textNode.nextSibling !== textRange.end) {
      return false;
    }
    if (fence.delta.length > 0) {
      textNode.appendData(fence.delta);
      textRange.canonical = undefined;
      codeNode.canonical = undefined;
      preNode!.canonical = undefined;
      if (viewportNode) {
        viewportNode.canonical = undefined;
      }
      root.canonical = undefined;
    }
    const syncAttr = (node: RenderedNode, name: string, value: string) => {
      const next: [string, string][] = node.attributes.map(([key, current]) =>
        key === name ? [key, value] : [key, current],
      );
      if (!next.some(([key]) => key === name)) {
        next.push([name, value]);
      }
      patchAttributes(node.element!, node.attributes, next);
      node.attributes = next;
      node.canonical = undefined;
    };
    if (root.tag === "div" && root.element && prevFence.wrapperClass !== fence.wrapperClass) {
      syncAttr(root, "class", fence.wrapperClass);
    }
    if (fence.copyPayload !== undefined && fence.copyPayload !== prevFence.copyPayload) {
      const actionsNode = headerNode?.children.find(
        (entry) => entry.tag === "div" && entry.element?.classList.contains("code-block-actions"),
      );
      const copyNode = actionsNode?.children.find((entry) => entry.key === "copy");
      if (!copyNode?.element) {
        return false;
      }
      syncAttr(copyNode, "data-code", fence.copyPayload);
      actionsNode!.canonical = undefined;
      headerNode!.canonical = undefined;
      root.canonical = undefined;
    }
    if (
      fence.interactive &&
      fence.hiddenLineCount > 0 &&
      fence.hiddenLineCount !== prevFence.hiddenLineCount
    ) {
      if (!expandNode?.element || !fence.expandAriaLabel || !fence.expandText) {
        return false;
      }
      const labelSpan = expandNode.children[1];
      const labelRange = labelSpan?.children[0];
      const labelText = labelRange?.start.nextSibling;
      if (
        !labelSpan ||
        !labelRange ||
        !(labelText instanceof Text) ||
        labelText.nextSibling !== labelRange.end
      ) {
        return false;
      }
      syncAttr(expandNode, "aria-label", fence.expandAriaLabel);
      labelText.data = fence.expandText;
      labelRange.canonical = undefined;
      labelSpan.canonical = undefined;
      root.canonical = undefined;
    }
    fragment.canonical = [];
    fragment.parsedHtml = after;
    return true;
  }

  #renderFragments(media?: MarkdownDomMedia): void {
    this.#usedSlots = new Set();
    const prefix = media?.prefix ?? "";
    const selector = this.#registerSessionTitle ? this.#sessionTitleSelector : undefined;
    for (const fragment of this.#fragments) {
      if (fragment.prefix !== prefix || fragment.parsedHtml !== fragment.html) {
        if (
          !media &&
          !fragment.prefix &&
          fragment === this.#tail &&
          (this.#updateTable(fragment, selector) || this.#updateFence(fragment))
        ) {
          continue;
        }
        fragment.canonical = parseCanonical(
          fragment.html,
          prefix,
          fragment.incremental,
          selector,
          fragment.incremental && !prefix && !fragment.prefix ? fragment.canonical : undefined,
        );
        fragment.prefix = prefix;
        fragment.parsedHtml = fragment.html;
      } else if (!media) {
        continue;
      }
      fragment.children = this.#reconcile(fragment, fragment.children, fragment.canonical, media);
    }
    for (const [index, slot] of this.#mediaSlots) {
      if (!this.#usedSlots.has(index)) {
        slot.root?.dispose();
        this.#mediaSlots.delete(index);
      }
    }
  }

  #reconcile(
    range: DomRange,
    previous: RenderedNode[],
    canonical: CanonicalNode[],
    media?: MarkdownDomMedia,
  ): RenderedNode[] {
    const remaining = new Map(previous.map((node) => [node.key, node]));
    let cursor = range.start.nextSibling!;
    const next = canonical.map((source) => {
      const node = remaining.get(source.key) ?? {
        ...createRange(range.end.parentNode!, range.end),
        key: source.key,
        attributes: [],
        children: [],
        opaque: false,
      };
      remaining.delete(source.key);
      if (cursor === range.end && node.start.nextSibling === node.end) {
        cursor = node.start;
      }
      moveRange(node, cursor);
      this.#updateNode(node, source, media);
      cursor = node.end.nextSibling!;
      return node;
    });
    for (const node of remaining.values()) {
      releaseSessionTitles(node);
      removeRange(node);
    }
    return next;
  }

  #updateNode(node: RenderedNode, source: CanonicalNode, media?: MarkdownDomMedia): void {
    if (source.slot !== undefined) {
      const index = source.slot;
      let slot = this.#mediaSlots.get(index);
      if (!slot) {
        slot = { element: document.createElement("div") };
        this.#mediaSlots.set(index, slot);
      }
      const root = media?.render(index, slot.element);
      if (root) {
        slot.root = root;
        root.setConnected(this.#connected);
        this.#usedSlots.add(index);
      }
      if (node.start.nextSibling !== slot.element || !root) {
        clearRenderedRange(node);
        if (root) {
          node.end.before(slot.element);
        }
      }
      node.canonical = undefined;
      node.element = undefined;
      node.content = undefined;
      node.children = [];
      node.attributes = [];
      node.tag = undefined;
      return;
    }
    if (node.canonical === source.canonical && !source.hasMedia) {
      return;
    }
    if (source.text !== undefined) {
      const first = node.start.nextSibling;
      if (first instanceof Text && first.nextSibling === node.end) {
        if (first.data !== source.text) {
          first.data = source.text;
        }
      } else {
        clearRenderedRange(node);
        node.end.before(document.createTextNode(source.text));
      }
      node.element = undefined;
      node.content = undefined;
      node.tag = undefined;
      node.attributes = [];
      node.children = [];
    } else if (source.tag && !source.opaque) {
      if (!node.element || node.tag !== source.tag || node.opaque) {
        clearRenderedRange(node);
        node.element = document.createElementNS(source.namespace ?? null, source.tag);
        node.end.before(node.element);
        node.attributes = [];
        node.children = [];
        node.content = createRange(node.element);
      }
      patchAttributes(node.element, node.attributes, source.attributes!);
      node.attributes = source.attributes!;
      node.children = this.#reconcile(node.content!, node.children, source.children, media);
      node.tag = source.tag;
    } else {
      clearRenderedRange(node);
      if (source.tag) {
        let content: Element | DocumentFragment;
        if (source.prepared) {
          const prepared = source.prepared;
          source.prepared = undefined;
          content = prepared;
        } else {
          const template = document.createElement("template");
          template.innerHTML = source.canonical
            .slice(source.canonical.indexOf(":") + 1)
            .replaceAll("\r", "&#13;");
          content = template.content;
        }
        const registerSessionTitle = this.#registerSessionTitle;
        const targets = registerSessionTitle
          ? [
              ...(content instanceof HTMLElement && content.matches(this.#sessionTitleSelector)
                ? [content]
                : []),
              ...content.querySelectorAll<HTMLElement>(this.#sessionTitleSelector),
            ]
          : [];
        node.end.before(content);
        if (registerSessionTitle && targets.length) {
          const releases = targets.map((target) =>
            registerSessionTitle(target, document.createElement("span")),
          );
          node.releaseSessionTitles = () => releases.forEach((release) => release());
        }
      }
      node.element = undefined;
      node.content = undefined;
      node.children = [];
      node.attributes = [];
      node.tag = source.tag;
    }
    node.opaque = source.opaque;
    node.canonical = source.canonical;
  }
}
