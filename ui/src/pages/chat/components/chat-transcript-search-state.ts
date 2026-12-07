import { createChangeListeners } from "../../../../../src/shared/listeners.js";
import type { TranscriptSearchQuery } from "../chat-transcript-query.ts";

export class TranscriptSearchState {
  private value: TranscriptSearchQuery & { open: boolean } = { open: false, query: "" };
  private readonly listeners = createChangeListeners();
  resumeEarlierHistory?: () => Promise<void>;
  private focusPending = false;
  private restoreFocus: (() => void) | undefined;

  get snapshot(): Readonly<TranscriptSearchQuery & { open: boolean }> {
    return this.value;
  }

  readonly subscribe = this.listeners.subscribe;

  reset(): void {
    this.focusPending = false;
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
    void query.ready?.then((ready) => {
      if (this.value.matches === query.matches) {
        this.publish(this.value.open, ready);
      }
    });
  }

  focusInput(element: HTMLInputElement): void {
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
    if (
      this.value.open === open &&
      this.value.query === query.query &&
      this.value.matches === query.matches
    ) {
      return;
    }
    this.value = { open, ...query };
    this.listeners.publish();
  }
}
