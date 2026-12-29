import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";

export type DraftStreamLoop<T = string> = Omit<
  ReturnType<typeof createDraftStreamLoop<T>>,
  "takePending"
> & {
  takePending?: () => T;
};

export function createDraftStreamLoop<T = string>(params: {
  throttleMs: number;
  coalesceInFlight?: boolean;
  isStopped: () => boolean;
  sendOrEditStreamMessage: (value: T) => Promise<void | boolean>;
  emptyValue?: T;
  isEmpty?: (value: T) => boolean;
  onBackgroundFlushError?: (err: unknown) => void;
}) {
  const throttleMs = resolveTimerTimeoutMs(params.throttleMs, 0, 0);
  const emptyValue = params.emptyValue ?? ("" as T);
  const isEmpty =
    params.isEmpty ?? ((value: T) => typeof value === "string" && value.trim().length === 0);
  const hasPendingValue = (value: T) =>
    typeof value === "string" ? value.length > 0 : !isEmpty(value);
  let lastSentAt = 0;
  let pendingValue = emptyValue;
  let inFlightPromise: Promise<void | boolean> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const retainUnsentValue = (value: T) => {
    if (!hasPendingValue(pendingValue)) {
      pendingValue = value;
    } else if (params.coalesceInFlight && !params.isStopped()) {
      schedule();
    }
  };

  const flush = async (background = false) => {
    clearTimer();
    while (!params.isStopped()) {
      if (inFlightPromise) {
        await inFlightPromise;
        if (background && params.coalesceInFlight) {
          return;
        }
        continue;
      }
      const value = pendingValue;
      if (isEmpty(value)) {
        pendingValue = emptyValue;
        return;
      }
      pendingValue = emptyValue;
      let sent: void | boolean;
      try {
        inFlightPromise = Promise.resolve(params.sendOrEditStreamMessage(value)).finally(() => {
          inFlightPromise = undefined;
        });
        sent = await inFlightPromise;
      } catch (err) {
        retainUnsentValue(value);
        throw err;
      }
      if (sent === false) {
        retainUnsentValue(value);
        return;
      }
      lastSentAt = Date.now();
      if (!hasPendingValue(pendingValue)) {
        return;
      }
      if (background && params.coalesceInFlight) {
        schedule();
        return;
      }
    }
  };

  const startBackgroundFlush = () => {
    void flush(true).catch((err: unknown) => {
      params.onBackgroundFlushError?.(err);
    });
  };

  const schedule = () => {
    if (timer) {
      return;
    }
    const delay = Math.max(0, throttleMs - (Date.now() - lastSentAt));
    timer = setTimeout(() => {
      startBackgroundFlush();
    }, delay);
  };

  return {
    update: (value: T) => {
      if (params.isStopped()) {
        return;
      }
      pendingValue = value;
      if (inFlightPromise) {
        if (!params.coalesceInFlight) {
          schedule();
        }
        return;
      }
      if (!timer && Date.now() - lastSentAt >= throttleMs) {
        startBackgroundFlush();
        return;
      }
      schedule();
    },
    flush: () => flush(),
    stop: () => {
      pendingValue = emptyValue;
      clearTimer();
    },
    resetPending: () => {
      pendingValue = emptyValue;
    },
    resetThrottleWindow: () => {
      lastSentAt = 0;
      clearTimer();
    },
    waitForInFlight: async () => {
      if (inFlightPromise) {
        await inFlightPromise;
      }
    },
    takePending: () => {
      const value = pendingValue;
      pendingValue = emptyValue;
      clearTimer();
      return value;
    },
  };
}
