import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { createDeferredCore } from "../shared/deferred.js";

export class MeetingNodeAudioPullWaiters {
  readonly #waiters = new Set<() => void>();

  get size(): number {
    return this.#waiters.size;
  }

  async wait(timeoutMs: number): Promise<void> {
    const { promise: ready, resolve: wake } = createDeferredCore();
    this.#waiters.add(wake);
    try {
      await raceWithTimeout(ready, timeoutMs, () => {});
    } finally {
      this.#waiters.delete(wake);
    }
  }

  wake(): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) {
      waiter();
    }
  }
}
