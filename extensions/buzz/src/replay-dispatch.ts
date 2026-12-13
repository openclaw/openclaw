import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";

const REPLAY_DISPATCH_CONCURRENCY = 8;
export const BUZZ_RECOVERY_LOOKBACK_SECONDS = 24 * 60 * 60;
export const BUZZ_REPLAY_DISPATCH_MAX_PENDING = 1_024;
const REPLAY_HISTORY_MAX_PER_ROOM = 100;

type BuzzReplayDispatchAdmission = "accepted" | "closed" | "overflow";

export type BuzzReplayDispatchReservation = {
  enqueue: (task: () => Promise<void>) => BuzzReplayDispatchAdmission;
  release: () => void;
};

export function createBuzzReplayDispatchQueue(params: { onTaskError: (error: unknown) => void }) {
  const pending: Array<() => Promise<void>> = [];
  let pendingHead = 0;
  let active = 0;
  let closed = false;
  const drained = createDeferred();

  const settleDrained = () => {
    if (closed && active === 0) {
      drained.resolve();
    }
  };

  let reserved = 0;
  const reservationWaiters: Array<{
    slots: number;
    resolve: (reservation: BuzzReplayDispatchReservation | undefined) => void;
  }> = [];
  const availableCapacity = () =>
    BUZZ_REPLAY_DISPATCH_MAX_PENDING - (pending.length - pendingHead) - reserved;

  const compactPending = () => {
    if (pendingHead > 256 && pendingHead * 2 >= pending.length) {
      pending.splice(0, pendingHead);
      pendingHead = 0;
    }
  };
  const drain = () => {
    if (closed) {
      return;
    }
    const startCount = Math.min(REPLAY_DISPATCH_CONCURRENCY - active, pending.length - pendingHead);
    for (let index = 0; index < startCount; index += 1) {
      const task = pending[pendingHead]!;
      pendingHead += 1;
      compactPending();
      active += 1;
      void Promise.resolve()
        .then(task)
        .catch(params.onTaskError)
        .finally(() => {
          active -= 1;
          settleDrained();
          drain();
        });
    }
    settleReservationWaiters();
  };

  const enqueueTask = (task: () => Promise<void>): BuzzReplayDispatchAdmission => {
    if (closed) {
      return "closed";
    }
    if (active < REPLAY_DISPATCH_CONCURRENCY) {
      pending.push(task);
      drain();
      return "accepted";
    }
    if (availableCapacity() <= 0) {
      return "overflow";
    }
    pending.push(task);
    return "accepted";
  };

  const createReservation = (slots: number): BuzzReplayDispatchReservation => {
    let remaining = slots;
    reserved += slots;
    return {
      enqueue(task) {
        if (closed) {
          return "closed";
        }
        if (remaining === 0) {
          return "overflow";
        }
        remaining -= 1;
        reserved -= 1;
        pending.push(task);
        drain();
        return "accepted";
      },
      release() {
        reserved -= remaining;
        remaining = 0;
        settleReservationWaiters();
      },
    };
  };

  const settleReservationWaiters = () => {
    while (reservationWaiters.length > 0) {
      const waiter = reservationWaiters[0]!;
      if (closed) {
        reservationWaiters.shift();
        waiter.resolve(undefined);
        continue;
      }
      if (availableCapacity() < waiter.slots) {
        return;
      }
      reservationWaiters.shift();
      waiter.resolve(createReservation(waiter.slots));
    }
  };

  return {
    enqueue: enqueueTask,
    async reserveCapacity(slots: number) {
      if (closed) {
        return undefined;
      }
      if (reservationWaiters.length === 0 && availableCapacity() >= slots) {
        return createReservation(slots);
      }
      return await new Promise<BuzzReplayDispatchReservation | undefined>((resolve) => {
        reservationWaiters.push({ slots, resolve });
      });
    },
    async close() {
      closed = true;
      pending.length = 0;
      pendingHead = 0;
      settleReservationWaiters();
      settleDrained();
      await drained.promise;
    },
  };
}

/** Coalesce overflow into one active recovery and one pending time range per room. */
export function createBuzzDroppedEventRecovery(params: {
  recover: (channelId: string, range: { since: number; until: number }) => Promise<void>;
  signal: AbortSignal;
}) {
  const dropped = new Map<string, { since: number; until: number }>();
  let started = false;
  const run = async (channelId: string, range: { since: number; until: number }) => {
    try {
      while (range.since <= range.until && !params.signal.aborted) {
        const pass = { ...range };
        range.since = Number.POSITIVE_INFINITY;
        range.until = Number.NEGATIVE_INFINITY;
        await params.recover(channelId, pass);
      }
    } finally {
      dropped.delete(channelId);
    }
  };
  return {
    record(channelId: string, createdAt: number) {
      const range = dropped.get(channelId);
      if (range) {
        range.since = Math.min(range.since, createdAt);
        range.until = Math.max(range.until, createdAt);
        return;
      }
      const next = { since: createdAt, until: createdAt };
      dropped.set(channelId, next);
      if (started) {
        void run(channelId, next);
      }
    },
    // Initial subscription history can overflow before the tracker is ready.
    start() {
      started = true;
      for (const [channelId, range] of dropped) {
        void run(channelId, range);
      }
    },
  };
}

export function resolveBuzzRoomHistoryLimit(roomCount: number): number {
  const totalCapacity = BUZZ_REPLAY_DISPATCH_MAX_PENDING + REPLAY_DISPATCH_CONCURRENCY;
  return Math.min(REPLAY_HISTORY_MAX_PER_ROOM, Math.floor(totalCapacity / roomCount));
}
