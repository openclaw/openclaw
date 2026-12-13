import type { Virtualizer } from "@tanstack/virtual-core";
import { resolveScrollBehavior } from "../../../lib/scroll-behavior.ts";
import type { TranscriptOffsetState } from "./chat-transcript-offset-observer.ts";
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

  start(
    target: TranscriptMessageTarget,
    state: Pick<TranscriptOffsetState, "scrollCommand">,
    virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
    rowIndexes: ReadonlyMap<string, number>,
    prepare: () => void,
  ): boolean {
    const row = rowFor(this.committed, target) ?? rowFor(this.candidate, target);
    if (!row) {
      return false;
    }
    prepare();
    state.scrollCommand = { behavior: resolveScrollBehavior(), target: "message", message: target };
    const index = rowIndexes.get(row);
    if (index !== undefined) {
      virtualizer.scrollToIndex(index, { align: "center" });
    }
    return true;
  }

  complete(
    root: Node | null,
    state: Pick<TranscriptOffsetState, "scrollCommand">,
    virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
    rowIndexesByKey: ReadonlyMap<string, number>,
  ): void {
    const command = state.scrollCommand;
    if (command?.target !== "message") {
      return;
    }
    if (this.reveal(root, command, state, virtualizer)) {
      return;
    }
    // Expanding folded work can move the target beyond the initially mounted rows.
    const rowKey = rowFor(this.committed, command.message);
    const rowIndex = rowKey ? rowIndexesByKey.get(rowKey) : undefined;
    if (rowIndex !== undefined) {
      // Native scroll and row mounts continue the reveal. Requesting another
      // render here can starve the offset notification that changes the range.
      virtualizer.scrollToIndex(rowIndex, { align: "center" });
    }
  }

  private reveal(
    root: Node | null,
    { message, behavior }: { message: TranscriptMessageTarget; behavior: ScrollBehavior },
    state: Pick<TranscriptOffsetState, "scrollCommand">,
    virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  ): boolean {
    const bubble =
      typeof message !== "string"
        ? this.messageElements.get(message.messageKey)
        : [...this.messageElements.values()].find(
            (candidate) =>
              root?.contains(candidate) &&
              (candidate.dataset.entryId ?? candidate.dataset.messageId) === message,
          );
    const element = virtualizer.scrollElement;
    // Parked DOM has no usable descendant geometry until its row becomes active.
    if (
      !bubble ||
      !root?.contains(bubble) ||
      !element ||
      bubble.closest(".chat-virtual-row[data-prepared-row]")
    ) {
      return false;
    }
    this.clear();
    // The layout read in scrolling also resets a repeated target's CSS animation.
    const rect = bubble.getBoundingClientRect();
    const offset =
      element.scrollTop +
      rect.top -
      element.getBoundingClientRect().top -
      element.clientTop +
      (rect.height - element.clientHeight) / 2;
    // The final bubble offset can arrive synchronously, including when it is already visible.
    state.scrollCommand = { behavior, target: "message-offset" };
    virtualizer.scrollToOffset(offset, { behavior });
    const duration = behavior === "auto" ? 1_000 : 1_200;
    const elements = [bubble];
    if (typeof message !== "string" && message.matchedKeys) {
      for (const key of message.matchedKeys) {
        const part = this.messageElements.get(key);
        if (
          part &&
          part !== bubble &&
          root.contains(part) &&
          !part.closest(".chat-virtual-row[data-prepared-row]")
        ) {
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
    return true;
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
