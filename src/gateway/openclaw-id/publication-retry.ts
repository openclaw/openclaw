import { SNAPSHOT_REPUBLISH_SECONDS } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";
import type { PublishOutcome } from "./publisher.js";

export const PUBLICATION_RETRY_INITIAL_MS = 2_000;
export const PUBLICATION_RETRY_MAX_MS = 5 * 60_000;
export const PUBLICATION_REFRESH_MS = SNAPSHOT_REPUBLISH_SECONDS * 1000 - 5 * 60_000;

export function publicationPending(record: StoredClaw | undefined): boolean {
  if (record?.client_trust?.delivery) {
    return Boolean(record.client_trust.delivery.pending);
  }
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

export function createPublicationRetry(params: PublicationRetryParams) {
  const initialDelay = params.initialDelayMs ?? PUBLICATION_RETRY_INITIAL_MS;
  const maxDelay = params.maxDelayMs ?? PUBLICATION_RETRY_MAX_MS;
  const random = params.random ?? Math.random;
  const refreshMs = params.refreshMs ?? PUBLICATION_REFRESH_MS;
  let active = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshAt: number | undefined;
  let running = false;
  let rerun = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryAt: number | undefined;

  const cancelTimer = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = undefined;
    retryAt = undefined;
  };

  const cancelRefresh = () => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
    }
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

  const delayFor = (n: number) => {
    const base = Math.min(maxDelay, initialDelay * 2 ** (n - 1));
    return Math.round(base * (0.8 + 0.2 * random()));
  };

  const schedule = () => {
    if (!active || timer) {
      return;
    }
    attempt += 1;
    const delay = delayFor(attempt);
    retryAt = Date.now() + delay;
    params.log.info(
      `openclaw-id: Discovery publication pending; retry ${attempt} in ${Math.round(delay / 1000)}s`,
    );
    timer = setTimeout(() => {
      timer = undefined;
      retryAt = undefined;
      void run();
    }, delay);
    timer.unref?.();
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
      attempt = 0;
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
    if (outcome?.state === "failed" && outcome.code !== "claw_changed") {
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
      cancelTimer();
      attempt = 0;
      await run();
    },

    async start(): Promise<void> {
      active = true;
      const current = params.current();
      if (running || (!current?.authority && !current?.client_trust?.delivery)) {
        return;
      }
      cancelTimer();
      attempt = 0;
      await run();
    },

    stop(): void {
      active = false;
      cancelTimer();
      cancelRefresh();
      attempt = 0;
    },

    nextRetryAt(): number | undefined {
      return retryAt;
    },

    nextRefreshAt(): number | undefined {
      return refreshAt;
    },
  };
}
