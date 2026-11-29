import { createChangeListeners } from "../../../../../src/shared/listeners.js";
import { composerInputFocusElement } from "../../../lib/composer-input.ts";

export class TranscriptSearchState {
  private value = { open: false, query: "" };
  private readonly listeners = createChangeListeners();
  resumeEarlierHistory?: () => Promise<void>;
  private focusPending = false;
  private returnFocusTarget: HTMLElement | null = null;
  private restoreFocus: (() => void) | undefined;

  get snapshot(): Readonly<{ open: boolean; query: string }> {
    return this.value;
  }

  readonly subscribe = this.listeners.subscribe;

  reset(): void {
    this.focusPending = false;
    this.returnFocusTarget = null;
    this.restoreFocus = undefined;
    this.publish(false, "");
  }

  toggle(event?: Event, restoreFocus?: () => void): void {
    if (this.value.open) {
      this.close();
      return;
    }
    const connected = (target: EventTarget | null | undefined) =>
      target instanceof HTMLElement && target.isConnected ? target : null;
    this.returnFocusTarget = connected(event?.target);
    this.restoreFocus = restoreFocus;
    this.focusPending = true;
    this.publish(true, "");
  }

  close(): void {
    const target = this.returnFocusTarget;
    const restoreFocus = this.restoreFocus;
    this.reset();
    queueMicrotask(() => {
      if (target?.isConnected) {
        const focusTarget =
          target instanceof HTMLTextAreaElement ? composerInputFocusElement(target) : target;
        focusTarget.focus({ preventScroll: true });
      } else {
        restoreFocus?.();
      }
    });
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
