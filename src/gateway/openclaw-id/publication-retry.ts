import { SNAPSHOT_REPUBLISH_SECONDS } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";
import type { PublishOutcome } from "./publisher.js";

export const PUBLICATION_RETRY_INITIAL_MS = 2_000;
export const PUBLICATION_RETRY_MAX_MS = 5 * 60_000;
export const PUBLICATION_REFRESH_MS = SNAPSHOT_REPUBLISH_SECONDS * 1000 - 5 * 60_000;

export function publicationPending(record: StoredClaw | undefined): boolean {
  if (!record?.authority || !record.discovery.owner_account_id) {
    return false;
  }
  return (
    record.discovery.publish_pending === true ||
    record.discovery.published_snapshot_seq < record.authority.seq ||
    record.discovery.published_binding_seq < (record.binding?.body.binding_seq ?? 0)
  );
}

type RetryLogger = { info: (message: string) => void; warn: (message: string) => void };

export type PublicationRetryParams = {
  publish: () => Promise<PublishOutcome | undefined>;
  current: () => StoredClaw | undefined;
  setPending: (pending: boolean) => Promise<void>;
  log: RetryLogger;
  initialDelayMs?: number;
  maxDelayMs?: number;
  refreshMs?: number;
  random?: () => number;
};

/** Bounded exponential backoff timer with up to 20% downward jitter so retries never pass the cap. */
export function createJitteredBackoffTimer(params: {
  initialDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
  onFire: () => void;
}) {
  const initialDelay = params.initialDelayMs ?? PUBLICATION_RETRY_INITIAL_MS;
  const maxDelay = params.maxDelayMs ?? PUBLICATION_RETRY_MAX_MS;
  const random = params.random ?? Math.random;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextAtMs: number | undefined;
  const cancel = (resetAttempt = false) => {
    clearTimeout(timer);
    timer = undefined;
    nextAtMs = undefined;
    if (resetAttempt) {
      attempt = 0;
    }
  };
  return {
    cancel,
    reset: () => {
      attempt = 0;
    },
    nextAt: () => nextAtMs,
    schedule: (replace = false): { attempt: number; delayMs: number } | undefined => {
      if (timer && !replace) {
        return undefined;
      }
      cancel();
      attempt += 1;
      const delayMs = Math.round(
        Math.min(maxDelay, initialDelay * 2 ** (attempt - 1)) * (0.8 + 0.2 * random()),
      );
      nextAtMs = Date.now() + delayMs;
      timer = setTimeout(() => {
        timer = undefined;
        nextAtMs = undefined;
        params.onFire();
      }, delayMs);
      timer.unref?.();
      return { attempt, delayMs };
    },
  };
}

/**
 * Creates the publication retrier. `request` asks for a publication after a
 * change; `resume` runs pending work now with the backoff reset (startup,
 * mailbox reconnect, a stale-seq refusal). Overlapping requests coalesce into
 * one follow-up attempt. `start` publishes once, and every success arms the next
 * re-sign. Retry and refresh timers run only between `start` and `stop`.
 */
export function createPublicationRetry(params: PublicationRetryParams) {
  const random = params.random ?? Math.random;
  const refreshMs = params.refreshMs ?? PUBLICATION_REFRESH_MS;
  let active = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshAt: number | undefined;
  let running = false;
  let rerun = false;
  const backoff = createJitteredBackoffTimer({
    initialDelayMs: params.initialDelayMs,
    maxDelayMs: params.maxDelayMs,
    random,
    onFire: () => void run(),
  });

  const cancelRefresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    refreshAt = undefined;
  };

  const armRefresh = () => {
    cancelRefresh();
    if (!active) {
      return;
    }
    const delay = Math.round(refreshMs * (0.9 + 0.1 * random()));
    refreshAt = Date.now() + delay;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      refreshAt = undefined;
      void run();
    }, delay);
    refreshTimer.unref?.();
  };

  const schedule = () => {
    const scheduled = active ? backoff.schedule() : undefined;
    if (scheduled) {
      params.log.info(
        `openclaw-id: Discovery publication pending; retry ${scheduled.attempt} in ${Math.round(scheduled.delayMs / 1000)}s`,
      );
    }
  };

  const publishWithRefresh = async (
    publish: PublicationRetryParams["publish"],
  ): Promise<PublishOutcome | undefined> => {
    const outcome = await publish();
    if (
      outcome?.state === "published" ||
      (outcome?.state === "failed" && outcome.code === "stale_snapshot")
    ) {
      armRefresh();
    }
    return outcome;
  };

  const attemptOnce = async (): Promise<"again" | "done"> => {
    rerun = false;
    const outcome = await publishWithRefresh(params.publish).catch(
      (error: unknown): PublishOutcome => ({
        state: "failed",
        code: "internal",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      }),
    );
    if (outcome?.state === "published") {
      backoff.reset();
      if (rerun) {
        return "again";
      }
      await params.setPending(false);
      if (rerun) {
        await params.setPending(true);
        return "again";
      }
      return "done";
    }
    if (outcome?.state === "failed" && outcome.retryable) {
      rerun = false;
      schedule();
      return "done";
    }
    if (outcome?.state === "failed") {
      params.log.warn(`openclaw-id: Discovery publication refused (${outcome.code}); kept pending`);
    }
    return "done";
  };

  const run = async (): Promise<void> => {
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      while ((await attemptOnce()) === "again") {}
    } finally {
      running = false;
    }
  };

  const adopt = async (outcome: PublishOutcome | undefined) => {
    if (outcome?.state === "failed") {
      await params.setPending(true);
      if (outcome.retryable && !running) {
        schedule();
      }
    }
    return outcome;
  };

  return {
    publishDirect: publishWithRefresh,

    publishAdopted: async (direct: PublicationRetryParams["publish"]) =>
      await adopt(await publishWithRefresh(direct)),

    adopt,

    async request(): Promise<void> {
      await params.setPending(true);
      await run();
    },

    async resume(): Promise<void> {
      if (running || !publicationPending(params.current())) {
        return;
      }
      backoff.cancel(true);
      await run();
    },

    async start(): Promise<void> {
      active = true;
      if (running || !params.current()?.authority) {
        return;
      }
      backoff.cancel(true);
      await run();
    },

    stop(): void {
      active = false;
      backoff.cancel(true);
      cancelRefresh();
    },

    nextRetryAt(): number | undefined {
      return backoff.nextAt();
    },

    nextRefreshAt(): number | undefined {
      return refreshAt;
    },
  };
}
