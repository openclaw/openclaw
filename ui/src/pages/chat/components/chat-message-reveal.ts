import type { TranscriptMessageTarget } from "./chat-transcript-session.ts";

type RevealRows = { byId: ReadonlyMap<string, string>; byKey: ReadonlyMap<string, string> };
const emptyRows: RevealRows = { byId: new Map(), byKey: new Map() };
const rowFor = (rows: RevealRows, target: TranscriptMessageTarget) =>
  typeof target === "string" ? rows.byId.get(target) : rows.byKey.get(target.messageKey);

export class ChatMessageReveal {
  candidate = emptyRows;
  committed = emptyRows;
  private highlight: { elements: HTMLElement[]; timer: number } | null = null;

  constructor(private readonly messageElements: ReadonlyMap<string, HTMLElement>) {}

  resetRows() {
    this.committed = this.candidate = emptyRows;
  }

  rowKey(target: TranscriptMessageTarget): string | undefined {
    return rowFor(this.committed, target) ?? rowFor(this.candidate, target);
  }

  find(root: Node | null, target: TranscriptMessageTarget): HTMLElement | undefined {
    const bubble =
      typeof target !== "string"
        ? this.messageElements.get(target.messageKey)
        : [...this.messageElements.values()].find(
            (candidate) =>
              root?.contains(candidate) &&
              (candidate.dataset.entryId ?? candidate.dataset.messageId) === target,
          );
    return bubble && root?.contains(bubble) ? bubble : undefined;
  }

  mark(
    root: Node,
    bubble: HTMLElement,
    target: TranscriptMessageTarget,
    behavior: ScrollBehavior,
  ): void {
    this.clear();
    const duration = behavior === "smooth" ? 1_200 : 1_000;
    const elements = [bubble];
    if (typeof target !== "string" && target.matchedKeys) {
      for (const key of target.matchedKeys) {
        const part = this.messageElements.get(key);
        if (part && part !== bubble && root.contains(part)) {
          elements.push(part);
        }
      }
    }
    for (const part of elements) {
      part.style.setProperty("--duration", `${duration}ms`);
      part.classList.add("chat-bubble--reply-target");
    }
    this.highlight = {
      elements,
      timer: window.setTimeout(() => this.clear(), duration),
    };
  }

  clear(): void {
    if (!this.highlight) {
      return;
    }
    window.clearTimeout(this.highlight.timer);
    for (const part of this.highlight.elements) {
      part.classList.remove("chat-bubble--reply-target");
      part.style.removeProperty("--duration");
    }
    this.highlight = null;
  }
}
