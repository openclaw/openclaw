import { OperationRetryWindow } from "../lib/operation-retry-window.ts";

export class PageRetryWindow extends OperationRetryWindow {
  #attempt = 0;
  #timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  constructor(
    key: `ui.${string}`,
    private readonly delays: readonly [number, ...number[]],
    private readonly defaultRetries = delays.length,
  ) {
    super(key);
  }

  get scheduled(): boolean {
    return this.#timer !== undefined;
  }

  cancel(): void {
    globalThis.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  override reset(): void {
    this.cancel();
    this.#attempt = 0;
    super.reset();
  }

  schedule(retry: () => void, exhausted?: () => void): void {
    if (this.scheduled) {
      return;
    }
    const delay = this.delays[Math.min(this.#attempt, this.delays.length - 1)]!;
    if (!this.admits(delay, this.#attempt < this.defaultRetries)) {
      exhausted?.();
      return;
    }
    this.#attempt++;
    this.#timer = globalThis.setTimeout(() => {
      this.#timer = undefined;
      if (this.admits(0, true)) {
        retry();
      } else {
        exhausted?.();
      }
    }, delay);
  }
}
