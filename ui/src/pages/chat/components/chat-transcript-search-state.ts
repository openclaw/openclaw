import { createChangeListeners } from "../../../../../src/shared/listeners.js";

export class TranscriptSearchState {
  private value = { open: false, query: "" };
  private readonly listeners = createChangeListeners();
  resumeEarlierHistory?: () => Promise<void>;
  private focusPending = false;
  private restoreFocus: (() => void) | undefined;

  get snapshot(): Readonly<{ open: boolean; query: string }> {
    return this.value;
  }

  readonly subscribe = this.listeners.subscribe;

  reset(): void {
    this.focusPending = false;
    this.restoreFocus = undefined;
    this.publish(false, "");
  }

  toggle(restoreFocus?: () => void): void {
    if (this.value.open) {
      this.close();
      return;
    }
    this.restoreFocus = restoreFocus;
    this.focusPending = true;
    this.publish(true, "");
  }

  close(): void {
    const restoreFocus = this.restoreFocus;
    this.reset();
    if (restoreFocus) {
      queueMicrotask(restoreFocus);
    }
  }

  setQuery(query: string): void {
    this.publish(this.value.open, query);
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

  private publish(open: boolean, query: string): void {
    if (this.value.open === open && this.value.query === query) {
      return;
    }
    this.value = { open, query };
    this.listeners.publish();
  }
}
