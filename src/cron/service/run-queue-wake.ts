import { setTimeout as delay } from "node:timers/promises";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import type { CronServiceState } from "./state.js";

type CronRunQueueOwner = {
  drain: () => Promise<void>;
  preservesCadence: (receiptId: string) => boolean | undefined;
};

const pendingQueues = new Map<CronServiceState, CronRunQueueOwner>();
const queueTurns = new Map<CronServiceState, Set<() => void>>();
const schedulers = new Map<CronServiceState, { refresh: () => void; drain: () => Promise<void> }>();

export function registerCronSchedulerRefresh(
  state: CronServiceState,
  refresh: () => void,
  drain: () => Promise<void>,
): () => void {
  schedulers.set(state, { refresh, drain });
  return () => {
    schedulers.delete(state);
  };
}

export function registerCronRunQueue(state: CronServiceState, owner: CronRunQueueOwner): void {
  pendingQueues.set(state, owner);
}

export function releaseCronRunQueue(state: CronServiceState): void {
  pendingQueues.delete(state);
}

export function listCronRunQueueOwners(state: CronServiceState): CronServiceState[] {
  const storeKey = state.deps.storeKey;
  return [...pendingQueues.keys()].filter((owner) => owner.deps.storeKey === storeKey);
}

export function isCronRunPreservingCadence(
  state: CronServiceState,
  receiptId: string | undefined,
): boolean {
  if (!receiptId) {
    return false;
  }
  for (const owner of listCronRunQueueOwners(state)) {
    const preserves = pendingQueues.get(owner)?.preservesCadence(receiptId);
    if (preserves !== undefined) {
      return preserves;
    }
  }
  return false;
}

async function drainAfterWake(owner: CronServiceState, drain: CronRunQueueOwner["drain"]) {
  for (let attempt = 0; !owner.stopped; attempt++) {
    try {
      return await drain();
    } catch (error) {
      if (attempt >= 2 || !isSqliteLockError(error) || hasSqliteWorkerOutcomeUnknown(error)) {
        owner.deps.log.warn({ err: String(error) }, "cron: queue drain delayed");
        return;
      }
      await delay(50 * (attempt + 1));
    }
  }
}

export function wakeCronRunQueues(state: CronServiceState): void {
  const storeKey = state.deps.storeKey;
  const handedOverWaiting = [...queueTurns.keys()].some(
    (owner) => owner.handedOver && owner.deps.storeKey === storeKey,
  );
  notifyCronRunQueueTurn(state);
  for (const [owner, { refresh, drain }] of schedulers) {
    if (owner.deps.storeKey === storeKey) {
      refresh();
      if (handedOverWaiting && !pendingQueues.has(owner)) {
        void drainAfterWake(owner, drain);
      }
    }
  }
  for (const [owner, { drain }] of pendingQueues) {
    if (owner.deps.storeKey === storeKey) {
      void drainAfterWake(owner, drain);
    }
  }
}

export function awaitCronRunQueueTurn(
  state: CronServiceState,
  signal: AbortSignal,
): { turn: Promise<void>; cancel: () => void } {
  let cancel = () => {};
  const turn = new Promise<void>((resolve) => {
    const waiters = queueTurns.get(state) ?? new Set();
    queueTurns.set(state, waiters);
    cancel = () => {
      signal.removeEventListener("abort", cancel);
      waiters.delete(cancel);
      if (!waiters.size && queueTurns.get(state) === waiters) {
        queueTurns.delete(state);
      }
      resolve();
    };
    waiters.add(cancel);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
    }
  });
  return { turn, cancel };
}

export function notifyCronRunQueueTurn(state: CronServiceState): void {
  for (const [owner, waiters] of queueTurns) {
    if (owner.deps.storeKey === state.deps.storeKey) {
      for (const settle of waiters) {
        settle();
      }
    }
  }
}
