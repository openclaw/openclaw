export type HarnessCompletionDelivery = {
  delivered: boolean;
  path: "steered" | "direct" | "queued" | "none";
  error?: string;
  reason?: string;
  recoveryPending?: true;
  recoveryBlocked?: true;
};

export type HarnessCompletionLifecycle<Completion> = {
  isCurrent(): boolean;
  readiness(): "ready" | "waiting" | "blocked" | "unavailable";
  observeConsumption(assertCurrent: () => void): Promise<boolean>;
  deliver(completion: Completion, assertCurrent: () => void): Promise<HarnessCompletionDelivery>;
  retire(
    outcome: "consumed" | "undelivered" | "unavailable",
    assertCurrent: () => void,
  ): Promise<void>;
  settleExecution(): void;
  onError(error: unknown): void;
};

/** Everyone who registered the same completion. Only the holder of `token` delivers it. */
type SharedCompletion = {
  consumed: boolean;
  retiring: boolean;
  token?: object;
  wake: Set<() => void>;
};

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
const completions = new Map<string, SharedCompletion>();

export const isDurableHarnessCompletionDelivery = ({
  delivered,
  path,
}: HarnessCompletionDelivery) => delivered && (path === "steered" || path === "direct");

export function registerDetachedCompletion<Completion>(
  key: string,
  lifecycle: HarnessCompletionLifecycle<Completion>,
) {
  const shared: SharedCompletion = completions.get(key) ?? {
    consumed: false,
    retiring: false,
    wake: new Set(),
  };
  completions.set(key, shared);
  const owner = {};
  let completion: Completion | undefined;
  let retiring = false;
  let released = false;
  let attemptCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  const isClosed = () => released || !lifecycle.isCurrent();
  const wakeAll = () => {
    for (const resumeObserver of shared.wake) {
      resumeObserver();
    }
  };
  const consume = () => {
    shared.consumed = true;
    wakeAll();
  };
  const assertActive = () => {
    if (isClosed()) {
      throw new Error("Completion registration is closed");
    }
  };
  const claim = () => {
    if (isClosed() || (shared.token && shared.token !== owner)) {
      return false;
    }
    shared.token = owner;
    return true;
  };
  const assertCurrent = () => {
    if (!claim()) {
      throw new Error("Completion delivery owner is no longer current");
    }
  };
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    shared.wake.delete(wake);
    clearTimeout(timer);
    timer = undefined;
    if (shared.token === owner) {
      shared.token = undefined;
      wakeAll();
    }
    if (shared.wake.size === 0 && completions.get(key) === shared) {
      completions.delete(key);
    }
  };
  const schedule = () => {
    if (timer || isClosed()) {
      return;
    }
    const delay = RETRY_DELAYS_MS[Math.min(attemptCount, RETRY_DELAYS_MS.length - 1)]!;
    if (!retiring && !shared.consumed) {
      attemptCount += 1;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void resume();
    }, delay);
    timer.unref();
  };
  const retireUnavailable = async () => {
    await lifecycle.retire("unavailable", assertCurrent);
    release();
  };
  const retire = async (): Promise<void> => {
    shared.retiring = true;
    const { consumed } = shared;
    try {
      await lifecycle.retire(consumed ? "consumed" : "undelivered", () => {
        assertCurrent();
        if (!consumed && shared.consumed) {
          throw new Error("Completion was consumed during retirement");
        }
      });
      wakeAll();
      release();
    } catch (error) {
      if (isClosed()) {
        return;
      }
      if (!consumed && shared.consumed) {
        await retire();
        return;
      }
      lifecycle.onError(error);
      schedule();
    }
  };
  const attempt = async () => {
    if (completion === undefined || timer || isClosed()) {
      inFlight = undefined;
      return;
    }
    let waiting = false;
    let consumedAtAdmission: boolean | undefined;
    try {
      if (shared.retiring && !shared.token && !shared.consumed) {
        await lifecycle.retire("unavailable", assertActive);
        release();
        return;
      }
      if (!claim()) {
        if (shared.consumed) {
          await lifecycle.retire("consumed", assertActive);
          release();
        }
        return;
      }
      if (lifecycle.readiness() === "blocked") {
        return;
      }
      if (await lifecycle.observeConsumption(assertCurrent)) {
        consume();
      }
      if (isClosed()) {
        return;
      }
      if (shared.consumed || retiring) {
        await retire();
        return;
      }
      const readiness = lifecycle.readiness();
      if (readiness === "unavailable") {
        await retireUnavailable();
        return;
      }
      if (readiness === "waiting") {
        waiting = true;
        return;
      }
      const delivery = await lifecycle.deliver(completion, () => {
        assertCurrent();
        consumedAtAdmission ??= shared.consumed;
        if (consumedAtAdmission) {
          throw new Error("Completion was already consumed");
        }
      });
      if (isClosed()) {
        return;
      }
      if (isDurableHarnessCompletionDelivery(delivery)) {
        consume();
      }
      retiring = shared.consumed || delivery.recoveryBlocked === true;
      if (retiring) {
        await retire();
      } else {
        schedule();
      }
    } catch (error) {
      if (isClosed()) {
        return;
      }
      if (consumedAtAdmission) {
        await retire();
        return;
      }
      if (lifecycle.readiness() === "unavailable") {
        await retireUnavailable();
        return;
      }
      lifecycle.onError(error);
      if (shared.consumed) {
        await retire();
      } else {
        schedule();
      }
    } finally {
      inFlight = undefined;
      if (!waiting) {
        lifecycle.settleExecution();
      }
    }
  };
  const resume = (): Promise<void> => {
    if (inFlight) {
      return inFlight;
    }
    const pending = Promise.resolve().then(attempt);
    inFlight = pending;
    void pending.catch(() => {
      if (inFlight === pending) {
        inFlight = undefined;
      }
    });
    return pending;
  };
  function wake() {
    clearTimeout(timer);
    timer = undefined;
    if (!released && completion !== undefined) {
      void resume();
    }
  }
  shared.wake.add(wake);
  return {
    complete(fact: Completion): Promise<void> {
      assertActive();
      completion = fact;
      return resume();
    },
    consume() {
      assertActive();
      consume();
    },
    waitForDelivery: async () => {
      await inFlight;
    },
    isConsumed: () => shared.consumed,
    isRetiring: () => retiring,
    release,
  };
}
