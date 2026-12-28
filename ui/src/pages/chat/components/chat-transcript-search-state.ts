import { createChangeListeners } from "../../../../../src/shared/listeners.js";
import type { TranscriptSearchQuery } from "../chat-transcript-query.ts";

export class TranscriptSearchState {
  private value: TranscriptSearchQuery & { open: boolean } = { open: false, query: "" };
  private readonly listeners = createChangeListeners();
  resumeEarlierHistory?: () => Promise<void>;
  private focusPending = false;
  // True from opening until the lazy field mounts or the user moves into an editor.
  capturesTyping = false;
  private restoreFocus: (() => void) | undefined;

  get snapshot(): Readonly<TranscriptSearchQuery & { open: boolean }> {
    return this.value;
  }

  readonly subscribe = this.listeners.subscribe;

  reset(): void {
    this.focusPending = false;
    this.capturesTyping = false;
    this.restoreFocus = undefined;
    this.publish(false);
  }

  toggle(restoreFocus?: () => void): void {
    if (this.value.open) {
      this.close();
      return;
    }
    this.restoreFocus = restoreFocus;
    this.focusPending = true;
    this.capturesTyping = true;
    this.publish(true);
  }

  close(): void {
    const restoreFocus = this.restoreFocus;
    this.reset();
    if (restoreFocus) {
      queueMicrotask(restoreFocus);
    }
  }

  setQuery(query: TranscriptSearchQuery): void {
    this.publish(this.value.open, query);
  }

  focusInput(element: HTMLInputElement): void {
    this.capturesTyping = false;
    if (!this.focusPending) {
      return;
    }
    this.focusPending = false;
    queueMicrotask(() => {
      if (element.isConnected) {
        element.focus({ preventScroll: true });
      }
    });
  }

  private publish(open: boolean, query: TranscriptSearchQuery = { query: "" }): void {
    if (this.value.open === open && this.value.query === query.query) {
      return;
    }
    this.value = { open, ...query };
    this.listeners.publish();
  }
}
