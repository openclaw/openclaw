import { lazyModule } from "solid-js";
import { ignoreOptionalImportFailure } from "../app/stale-chunk-reload.ts";
import { t } from "../i18n/index.ts";
import { registerCodeBlocksEnglish } from "../i18n/locales/en-code-blocks.ts";
import { cancelLayout, scheduleLayout } from "../lib/layout-frame.ts";
import { subscribeDocumentVisibility } from "../lib/reactive/platform.ts";
import { measureCodeBlockWidthOverflow } from "./markdown-code-blocks.ts";
import type { MarkdownCodeHighlights } from "./markdown-code-highlight.ts";
import { enhanceMarkdownTables, releaseMarkdownTables } from "./markdown-tables.ts";

registerCodeBlocksEnglish();

const loadHighlights = lazyModule(() => import("./markdown-code-highlight.ts"));
let codeBlockRegionSequence = 0;
const blockSelector = ".code-block-wrapper, .markdown-mermaid";
const fileLinkSelector = "a[data-file-path], span[data-file-path]";
export class MarkdownBlocks {
  #fileLinkScope: string | undefined;
  #observing = false;
  #scanPending = false;
  #presented = false;
  #active = false;
  #disposed = false;
  #codeHighlights: MarkdownCodeHighlights | undefined;
  #loadingHighlights = false;

  readonly #stopVisibility: () => void;

  readonly #root: HTMLElement;
  readonly #onFileLinks: ((links: HTMLElement[]) => void) | undefined;

  constructor(root: HTMLElement, onFileLinks?: (links: HTMLElement[]) => void) {
    this.#root = root;
    this.#onFileLinks = onFileLinks;
    this.#stopVisibility = subscribeDocumentVisibility(document, () => {
      this.update(this.#presented);
    });
  }

  readonly #pendingBlocks = new Set<HTMLElement>();
  readonly #pendingFileLinks = new Set<HTMLElement>();
  readonly #observedNodes = new Set<HTMLElement>();
  readonly #pendingWidths = new Set<HTMLElement>();
  readonly #resizeObserver = new ResizeObserver((entries) => {
    if (!this.#active || this.#disposed) {
      return;
    }
    const wrappers = new Set(
      entries.map(({ target }) => target.closest<HTMLElement>(".code-block-wrapper")),
    );
    for (const wrapper of wrappers) {
      if (wrapper) {
        this.#pendingWidths.add(wrapper);
      }
    }
    if (this.#pendingWidths.size) {
      scheduleLayout(this.#pendingWidths, () => {
        const updates = [...this.#pendingWidths].map((wrapper) =>
          this.#root.contains(wrapper) ? measureCodeBlockWidthOverflow(wrapper) : undefined,
        );
        this.#pendingWidths.clear();
        return () => updates.forEach((update) => update?.());
      });
    }
  });
  readonly #mutationObserver = new MutationObserver((records) => {
    this.#collectMutations(records);
    if (this.#pendingBlocks.size || this.#pendingFileLinks.size) {
      this.#scheduleScan();
    }
  });

  #collectMutations(records: MutationRecord[]): void {
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      const block = target?.closest<HTMLElement>(blockSelector);
      if (
        target?.localName === "code" &&
        target.hasAttribute("data-code-highlight") &&
        target.parentElement?.localName === "pre" &&
        block
      ) {
        continue;
      }
      if (block) {
        this.#pendingBlocks.add(block);
      }
      if (record.type === "attributes" && target instanceof HTMLElement) {
        this.#collectBlocks(target);
      }
      for (const node of record.addedNodes) {
        if (node instanceof HTMLElement) {
          this.#collectBlocks(node);
        }
      }
      for (const node of record.removedNodes) {
        if (!(node instanceof HTMLElement) || this.#root.contains(node)) {
          continue;
        }
        const removed = [node, ...node.querySelectorAll<HTMLElement>(".code-block-viewport, code")];
        for (const observed of removed) {
          if (this.#observedNodes.delete(observed)) {
            this.#resizeObserver.unobserve(observed);
          }
        }
      }
    }
    this.#codeHighlights?.prune();
  }

  refreshFileLinks(scope: string | undefined): void {
    if (this.#fileLinkScope === scope) {
      return;
    }
    this.#fileLinkScope = scope;
    this.#collectBlocks(this.#root, fileLinkSelector);
  }

  update(presented: boolean): void {
    this.#presented = presented;
    this.#active = presented && document.visibilityState !== "hidden";
    if (this.#active) {
      this.#codeHighlights?.resume();
      this.#scheduleScan();
    } else {
      this.#release();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#stopVisibility();
    this.#release();
    this.#codeHighlights?.dispose();
  }

  #release(): void {
    this.#mutationObserver.disconnect();
    this.#observing = false;
    this.#pendingBlocks.clear();
    this.#pendingFileLinks.clear();
    this.#resizeObserver.disconnect();
    this.#observedNodes.clear();
    cancelLayout(this.#pendingWidths);
    this.#pendingWidths.clear();
    this.#codeHighlights?.pause();
    releaseMarkdownTables(this.#root);
  }

  #scheduleScan(): void {
    if (this.#scanPending || !this.#active || this.#disposed) {
      return;
    }
    this.#scanPending = true;
    queueMicrotask(() => {
      this.#scanPending = false;
      if (this.#active && !this.#disposed && this.#root.isConnected) {
        this.#scan(this.#root);
      }
    });
  }

  async #prepareHighlights(root: HTMLElement): Promise<void> {
    this.#loadingHighlights = true;
    try {
      await loadHighlights();
    } catch (error) {
      ignoreOptionalImportFailure(error);
      return;
    } finally {
      this.#loadingHighlights = false;
    }
    if (this.#active && !this.#disposed && root.isConnected) {
      this.#collectBlocks(root, ".code-block-wrapper");
      this.#scheduleScan();
    }
  }

  #scan(root: HTMLElement): void {
    enhanceMarkdownTables(root);
    if (!this.#observing) {
      this.#collectBlocks(root);
      this.#mutationObserver.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-chat-streaming"],
      });
      this.#observing = true;
    }
    this.#collectMutations(this.#mutationObserver.takeRecords());
    this.#flushFileLinks(root);
    for (const wrapper of this.#pendingBlocks) {
      this.#pendingBlocks.delete(wrapper);
      if (!root.contains(wrapper)) {
        continue;
      }
      if (wrapper.matches(".markdown-mermaid")) {
        if (!wrapper.querySelector("openclaw-mermaid") && wrapper.querySelector("pre code")) {
          const isCurrent = () =>
            this.#active && !this.#disposed && root.isConnected && root.contains(wrapper);
          void import("./markdown-mermaid.tsx").then(
            ({ mountMermaidBlocks }) => {
              if (isCurrent()) {
                mountMermaidBlocks(wrapper);
              }
            },
            () => {
              if (!isCurrent() || !wrapper.matches(".markdown-mermaid")) {
                return;
              }
              wrapper.classList.remove("markdown-mermaid");
              wrapper.prepend(t("chat.mermaid.rendererError"));
            },
          );
        }
        continue;
      }
      const viewport = wrapper.querySelector<HTMLElement>(".code-block-viewport");
      const code = viewport?.querySelector<HTMLElement>("code");
      if (!viewport || !code) {
        continue;
      }
      if (code.hasAttribute("data-code-highlight")) {
        const loaded = loadHighlights.peek();
        if (loaded) {
          this.#codeHighlights ??= new loaded.MarkdownCodeHighlights(root);
          this.#codeHighlights.sync(wrapper, viewport, code);
        } else if (!this.#loadingHighlights) {
          void this.#prepareHighlights(root);
        }
      }
      const expandButton = wrapper.querySelector<HTMLButtonElement>(".code-block-expand");
      if (expandButton) {
        if (!viewport.id) {
          viewport.id = `code-block-${++codeBlockRegionSequence}`;
        }
        if (expandButton.getAttribute("aria-controls") !== viewport.id) {
          expandButton.setAttribute("aria-controls", viewport.id);
        }
      }
      for (const node of [viewport, code]) {
        if (!this.#observedNodes.has(node)) {
          this.#observedNodes.add(node);
          this.#resizeObserver.observe(node);
        }
      }
    }
  }

  #collectBlocks(
    root: HTMLElement,
    selector = this.#onFileLinks ? `${blockSelector}, ${fileLinkSelector}` : blockSelector,
  ): void {
    for (const element of [root, ...root.querySelectorAll<HTMLElement>(selector)]) {
      if (element.matches(blockSelector)) {
        this.#pendingBlocks.add(element);
      } else if (this.#onFileLinks && element.matches(fileLinkSelector)) {
        this.#pendingFileLinks.add(element);
      }
    }
  }

  #flushFileLinks(root: HTMLElement): void {
    const links = [...this.#pendingFileLinks].filter(
      (link) => root.contains(link) && !link.closest('[data-chat-streaming="true"]'),
    );
    this.#pendingFileLinks.clear();
    if (links.length) {
      this.#onFileLinks?.(links);
    }
  }
}
