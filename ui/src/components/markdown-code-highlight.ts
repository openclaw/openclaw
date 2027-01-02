import { listen } from "../lib/reactive/listener.ts";
import { observeIntersection } from "../lib/reactive/observers.ts";
import type {
  CodeHighlightChunk,
  CodeHighlightReply,
  CodeHighlightRequest,
} from "./markdown-code-highlight-chunks.ts";

let worker: Worker | undefined;
let workerUsers = 0;
let sequence = 0;
const pending = new Map<number, (reply: CodeHighlightReply) => void>();

const SAFE_HIGHLIGHT_CLASS_RE = /^[a-z0-9 _-]+$/iu;

type HighlightResult = {
  readonly classes: readonly string[];
  readonly chunks: readonly CodeHighlightChunk[] | null;
  readonly previewEnd: number;
  readonly highlighted: boolean;
};

const HIGHLIGHT_CACHE_LIMIT = 32;
const HIGHLIGHT_CACHE_CHARS = 2_000_000;
const highlightCache = new Map<string, { result: HighlightResult; chars: number }>();
let highlightCacheChars = 0;

function sanitizeHighlightClasses(classes: readonly string[]): string[] {
  return classes.map((name) => {
    const trimmed = name.trim();
    return trimmed && SAFE_HIGHLIGHT_CLASS_RE.test(trimmed) ? trimmed : "";
  });
}

function appendHighlightChunk(
  fragment: DocumentFragment,
  chunk: CodeHighlightChunk,
  classes: readonly string[],
): void {
  const stack: Node[] = [fragment];
  for (const op of chunk.ops) {
    if (typeof op === "string") {
      stack.at(-1)!.appendChild(document.createTextNode(op));
    } else if (op === -1) {
      if (stack.length > 1) {
        stack.pop();
      }
    } else {
      const span = document.createElement("span");
      const className = classes[op];
      if (className) {
        span.className = className;
      }
      stack.at(-1)!.appendChild(span);
      stack.push(span);
    }
  }
}

function estimateHighlightChars(result: HighlightResult): number {
  if (!result.chunks) {
    return 0;
  }
  let total = 0;
  for (const name of result.classes) {
    total += name.length;
  }
  for (const chunk of result.chunks) {
    for (const op of chunk.ops) {
      total += typeof op === "string" ? op.length : 4;
    }
  }
  return total;
}

function retainWorker() {
  workerUsers += 1;
  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    if (--workerUsers === 0) {
      worker?.terminate();
      worker = undefined;
      pending.clear();
    }
  };
}

function requestHighlight(
  source: string,
  language: string,
  receive: (reply: HighlightResult) => void,
) {
  if (highlightCache.size) {
    const key = `${language.length}:${language}${source}`;
    const cached = highlightCache.get(key);
    if (cached) {
      highlightCache.delete(key);
      highlightCache.set(key, cached);
      let active = true;
      queueMicrotask(() => {
        if (active) {
          receive(cached.result);
        }
      });
      return () => {
        active = false;
      };
    }
  }
  const id = ++sequence;
  if (!worker) {
    worker = new Worker(new URL("./markdown-code-highlight.worker.ts", import.meta.url), {
      type: "module",
    });
    listen(worker, "message", ({ data }: MessageEvent<CodeHighlightReply>) => {
      const callback = pending.get(data.id);
      pending.delete(data.id);
      callback?.(data);
    });
    listen(worker, "error", () => {
      worker?.terminate();
      worker = undefined;
      const callbacks = [...pending];
      pending.clear();
      for (const [requestId, callback] of callbacks) {
        callback({ id: requestId, classes: [], chunks: null, previewEnd: 0, highlighted: false });
      }
    });
  }
  pending.set(id, (reply) => {
    receive({
      classes: sanitizeHighlightClasses(reply.classes),
      chunks: reply.chunks,
      previewEnd: reply.previewEnd,
      highlighted: reply.highlighted,
    });
  });
  worker.postMessage({ id, source, language } satisfies CodeHighlightRequest, { transfer: [] });
  return () => pending.delete(id);
}

type Block = {
  wrapper: HTMLElement;
  viewport: HTMLElement;
  code: HTMLElement;
  language: string;
  source: string;
  tail: Text;
  visible: boolean;
  applied: number;
  next: number;
  pendingFragment?: DocumentFragment;
  pendingApplied: number;
  reply?: HighlightResult;
  result?: HighlightResult;
  complete: boolean;
  frame?: number;
  cancel?: () => void;
  releaseWorker?: () => void;
  stopObserving?: () => void;
  stopSelection?: () => void;
};

export class MarkdownCodeHighlights {
  readonly #blocks = new Map<HTMLElement, Block>();
  #active = true;
  #stopClick: (() => void) | undefined;

  readonly #root: HTMLElement;

  constructor(root: HTMLElement) {
    this.#root = root;
    this.resume();
  }

  sync(wrapper: HTMLElement, viewport: HTMLElement, code: HTMLElement): void {
    const current = this.#blocks.get(wrapper);
    if (current?.code === code) {
      this.#observe(current);
      this.#schedule(current);
      return;
    }
    if (current) {
      this.#retire(current);
    }
    const tail =
      code.firstChild instanceof Text && code.childNodes.length === 1
        ? code.firstChild
        : document.createTextNode(code.textContent ?? "");
    if (tail.parentNode !== code) {
      code.replaceChildren(tail);
    }
    const block: Block = {
      wrapper,
      viewport,
      code,
      language: code.getAttribute("data-code-highlight") ?? "",
      source: tail.data,
      tail,
      visible: false,
      applied: 0,
      next: 0,
      pendingApplied: 0,
      complete: false,
    };
    this.#blocks.set(wrapper, block);
    this.#observe(block);
  }

  prune(): void {
    for (const block of this.#blocks.values()) {
      if (!this.#root.contains(block.code)) {
        this.#retire(block);
        this.#blocks.delete(block.wrapper);
      }
    }
  }

  resume(): void {
    this.#active = true;
    this.#stopClick ??= listen(this.#root, "click", (event) => {
      const target = event.target;
      const wrapper =
        target instanceof Element && target.closest<HTMLElement>(".code-block-wrapper");
      const block = wrapper && this.#blocks.get(wrapper);
      if (block) {
        this.#schedule(block);
      }
    });
    for (const block of this.#blocks.values()) {
      this.#observe(block);
    }
  }

  pause(): void {
    this.#active = false;
    this.#stopClick?.();
    this.#stopClick = undefined;
    for (const block of this.#blocks.values()) {
      this.#retire(block);
    }
  }

  dispose(): void {
    this.pause();
    this.#blocks.clear();
  }

  #resetPending(block: Block): void {
    block.pendingFragment = undefined;
    block.pendingApplied = block.applied;
    block.next = 0;
    const chunks = block.reply?.chunks;
    if (!chunks) {
      return;
    }
    while ((chunks[block.next]?.to ?? Infinity) <= block.applied) {
      block.next += 1;
    }
  }

  #retire(block: Block): void {
    block.stopObserving?.();
    block.stopObserving = undefined;
    block.visible = false;
    this.#cancel(block);
    this.#resetPending(block);
    const result = block.result;
    if (!result?.chunks) {
      return;
    }
    const key = `${block.language.length}:${block.language}${block.source}`;
    const chars = key.length + estimateHighlightChars(result);
    if (chars > HIGHLIGHT_CACHE_CHARS) {
      return;
    }
    highlightCacheChars -= highlightCache.get(key)?.chars ?? 0;
    highlightCache.delete(key);
    highlightCache.set(key, { result, chars });
    highlightCacheChars += chars;
    while (
      highlightCache.size > HIGHLIGHT_CACHE_LIMIT ||
      highlightCacheChars > HIGHLIGHT_CACHE_CHARS
    ) {
      const [oldest, entry] = highlightCache.entries().next().value!;
      highlightCache.delete(oldest);
      highlightCacheChars -= entry.chars;
    }
  }

  #cancel(block: Block): void {
    if (block.frame !== undefined) {
      cancelAnimationFrame(block.frame);
      block.frame = undefined;
    }
    block.cancel?.();
    block.cancel = undefined;
    block.releaseWorker?.();
    block.releaseWorker = undefined;
    block.stopSelection?.();
    block.stopSelection = undefined;
  }

  #observe(block: Block): void {
    if (!this.#active || block.stopObserving || block.complete) {
      return;
    }
    block.stopObserving = observeIntersection(
      [block.viewport],
      (entries) => {
        block.visible = entries.at(-1)?.isIntersecting === true;
        if (!block.visible) {
          this.#cancel(block);
        } else if (block.reply) {
          this.#schedule(block);
        } else if (!block.cancel) {
          block.releaseWorker ??= retainWorker();
          try {
            block.cancel = requestHighlight(block.source, block.language, (reply) => {
              block.cancel = undefined;
              block.releaseWorker?.();
              block.releaseWorker = undefined;
              if (!this.#current(block)) {
                return;
              }
              block.result = reply.chunks === null ? undefined : reply;
              if (!reply.highlighted || !reply.chunks?.length) {
                this.#finish(block);
                return;
              }
              block.reply = reply;
              while ((reply.chunks[block.next]?.to ?? Infinity) <= block.applied) {
                block.next += 1;
              }
              if (reply.highlighted) {
                block.code.classList.add("hljs");
              }
              this.#schedule(block);
            });
          } catch {
            this.#finish(block);
          }
        }
      },
      { rootMargin: "240px 0px" },
    );
  }

  #current(block: Block): boolean {
    return (
      this.#active &&
      block.visible &&
      this.#blocks.get(block.wrapper) === block &&
      this.#root.contains(block.code)
    );
  }

  #finish(block: Block): void {
    block.complete = true;
    block.stopObserving?.();
    block.stopObserving = undefined;
    this.#cancel(block);
  }

  #schedule(block: Block): void {
    const reply = block.reply;
    if (
      !this.#current(block) ||
      block.frame !== undefined ||
      !reply ||
      (!reply.chunks?.[block.next] && !block.pendingFragment)
    ) {
      return;
    }
    block.frame = requestAnimationFrame(() => {
      block.frame = undefined;
      if (!this.#current(block)) {
        return;
      }
      const selection = this.#root.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed) {
        for (let index = 0; index < selection.rangeCount; index += 1) {
          if (selection.getRangeAt(index).intersectsNode(block.code)) {
            block.stopSelection ??= listen(this.#root.ownerDocument, "selectionchange", () => {
              block.stopSelection?.();
              block.stopSelection = undefined;
              this.#schedule(block);
            });
            return;
          }
        }
      }
      const deadline = performance.now() + 8;
      const fragment = (block.pendingFragment ??= document.createDocumentFragment());
      let builtInFrame = false;
      let done = block.next === reply.chunks!.length;
      let pausedForPreview = false;
      while (!done) {
        const chunk = reply.chunks![block.next]!;
        if (!block.wrapper.classList.contains("is-expanded") && chunk.to > reply.previewEnd) {
          pausedForPreview = true;
          break;
        }
        appendHighlightChunk(fragment, chunk, reply.classes);
        block.pendingApplied = chunk.to;
        block.next += 1;
        builtInFrame = true;
        if (block.next === reply.chunks!.length) {
          done = true;
          break;
        }
        if (performance.now() >= deadline) {
          break;
        }
      }
      if (pausedForPreview && block.pendingApplied > reply.previewEnd) {
        this.#resetPending(block);
        return;
      }
      if (
        done &&
        builtInFrame &&
        block.pendingApplied > block.applied &&
        performance.now() >= deadline
      ) {
        this.#schedule(block);
        return;
      }
      if (done || pausedForPreview) {
        if (block.pendingApplied > block.applied) {
          block.tail.before(fragment);
          if (done) {
            block.tail.remove();
          } else {
            block.tail.deleteData(0, block.pendingApplied - block.applied);
          }
          block.applied = block.pendingApplied;
        } else if (done) {
          block.tail.remove();
        }
        block.pendingFragment = undefined;
      }
      if (done) {
        block.reply = undefined;
        this.#finish(block);
        return;
      }
      if (!pausedForPreview) {
        this.#schedule(block);
      }
    });
  }
}
