import { configuredUiTimeoutMs } from "../lib/ui-timeouts.ts";

export class PageRetryWindow {
  #attempt = 0;
  #deadline: number | undefined;

  constructor(
    private readonly key: `ui.${string}`,
    private readonly delays: readonly [number, ...number[]],
    private readonly defaultRetries = delays.length,
  ) {}

  reset(): void {
    this.#attempt = 0;
    this.#deadline = undefined;
  }

  nextDelay(): number | undefined {
    const now = performance.now();
    if (this.#attempt === 0) {
      const waitMs = configuredUiTimeoutMs(this.key);
      this.#deadline = waitMs === undefined ? undefined : now + waitMs;
    }
    if (
      this.#deadline === undefined ? this.#attempt >= this.defaultRetries : now >= this.#deadline
    ) {
      return undefined;
    }
    const delay = this.delays[Math.min(this.#attempt++, this.delays.length - 1)]!;
    return this.#deadline === undefined ? delay : Math.min(delay, this.#deadline - now);
  }
}
