import { randomUUID } from "node:crypto";
import { runEngineStoreOperation } from "openclaw/plugin-sdk/database-engine-runtime";
import { materializeErrorStack } from "openclaw/plugin-sdk/error-runtime";
import { resolveGlobalMap, resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import type { XCostLimits } from "./cost-limits.js";

const X_STREAM_HEADROOM_MICRO_USD = 500_000;
const MICRO_USD = 1_000_000;
const RETENTION_MS = 70 * 24 * 60 * 60_000;

export type XSpendStatus = Awaited<ReturnType<XSpend["status"]>>;

export const XBudgetExceededError = resolveGlobalSingleton(
  Symbol.for("openclaw.x.budget-exceeded-error"),
  () =>
    class extends Error {
      constructor(
        message: string,
        readonly exhaustedUntil: number,
      ) {
        super(message);
        this.name = "XBudgetExceededError";
      }
    },
);
export type XBudgetExceededError = InstanceType<typeof XBudgetExceededError>;

type SpendRuntime = {
  state: Pick<PluginRuntime["state"], "openKeyedStore" | "resolveStateDir">;
  logging: Pick<PluginRuntime["logging"], "getChildLogger">;
};
type Period = { day: string; cycle: string; dayEnd: number; cycleEnd: number };
type Pending = { key: string; amount: number; day: string; cycle: string };
type SpendOwner = ReturnType<typeof createSpendOwner>;

const owners = resolveGlobalMap<string, SpendOwner>(
  Symbol.for("openclaw.x.spend"),
  async (active) => {
    await Promise.all([...active.values()].map((owner) => owner.close()));
    active.clear();
  },
  "close-and-restart",
);

function periodAt(now: number, cycleStartDay: number): Period {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const cycleMonth = date.getUTCDate() < cycleStartDay ? month - 1 : month;
  return {
    day: date.toISOString().slice(0, 10),
    cycle: new Date(Date.UTC(year, cycleMonth, cycleStartDay)).toISOString().slice(0, 10),
    dayEnd: Date.UTC(year, month, date.getUTCDate() + 1),
    cycleEnd: Date.UTC(year, cycleMonth + 1, cycleStartDay),
  };
}

function checkedAmount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("X spend must be a nonnegative safe integer in micro-dollars");
  }
  return value;
}

class SpendReadUnavailable extends Error {}

function createSpendOwner(runtime: SpendRuntime, accountId: string, getLimits: () => XCostLimits) {
  const prefix = `${encodeURIComponent(accountId)}:`;
  const openStore = (current: SpendRuntime) =>
    current.state.openKeyedStore<number>({
      namespace: "x.spend",
      maxEntries: 200_000,
      overflowPolicy: "reject-new",
      defaultTtlMs: RETENTION_MS,
    });
  let store = openStore(runtime);
  let state = runtime.state;
  let logger = runtime.logging.getChildLogger({ channel: "x", accountId });
  let limits = getLimits;
  let tail: Promise<unknown> = Promise.resolve();
  let initialized = false;
  let failure: Error | undefined;
  const settlements = new Map<string, () => Promise<void>>();
  const inventory = async <T>(writer: boolean, run: () => Promise<T>) => {
    try {
      return await (writer ? runEngineStoreOperation({ intent: "write", run }) : run());
    } catch (cause) {
      throw new SpendReadUnavailable("X spend inventory unavailable; paid requests paused", {
        cause,
      });
    }
  };
  let refusedAmount = 0;
  let warnedUntil: number | undefined;
  let reconciledCycle: string | undefined;
  const pending = new Map<string, Pending>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(async () => {
      if (failure) {
        throw failure;
      }
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof XBudgetExceededError) && !(error instanceof SpendReadUnavailable)) {
          failure = new Error("X spend accounting unavailable; paid requests paused", {
            cause: error,
          });
          materializeErrorStack(failure);
          notify();
        }
        throw error;
      }
    });
    tail = result.catch(() => undefined);
    return result;
  };
  const bucketKey = (kind: "day" | "cycle", date: string) => `${prefix}${kind}:${date}`;
  const read = async (key: string, writer = true) =>
    checkedAmount((await inventory(writer, () => store.lookup(key))) ?? 0);
  const finish = async (reservation: Pending, actual: number, current: Period) => {
    if (actual) {
      const keys = new Set([
        bucketKey("day", reservation.day),
        bucketKey("day", current.day),
        bucketKey("cycle", reservation.cycle),
        bucketKey("cycle", current.cycle),
      ]);
      if (reservation.day !== current.day) {
        keys.add(`${prefix}overlap:${reservation.day}:${current.day}`);
      }
      const updates = new Map<string, number>();
      for (const key of keys) {
        updates.set(key, checkedAmount((await read(key)) + actual));
      }
      for (const [key, amount] of updates) {
        await store.register(key, amount);
      }
    }
    await store.delete(reservation.key);
    pending.delete(reservation.key);
  };
  const flushSettlements = async () => {
    for (const [key, commit] of settlements) {
      await commit();
      settlements.delete(key);
    }
  };
  const settlePending = async (reservation: Pending, actual: number) => {
    const current = periodAt(Date.now(), limits().cycleStartDay);
    settlements.set(reservation.key, () => finish(reservation, actual, current));
    await flushSettlements();
  };
  const initialize = async () => {
    if (initialized) {
      return;
    }
    const pendingPrefix = `${prefix}pending:`;
    for (const entry of await inventory(true, () => store.entries())) {
      if (!entry.key.startsWith(pendingPrefix)) {
        continue;
      }
      const [day, cycle] = entry.key.slice(pendingPrefix.length).split(":");
      if (
        !day ||
        !cycle ||
        !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(cycle)
      ) {
        throw new Error("Invalid persisted X spend reservation");
      }
      const reservation = { key: entry.key, amount: checkedAmount(entry.value), day, cycle };
      await finish(reservation, reservation.amount, periodAt(Date.now(), limits().cycleStartDay));
    }
    initialized = true;
  };
  const snapshot = async (mode: "admission" | "status" | "notice" = "admission") => {
    const writer = mode !== "status";
    if (mode === "admission") {
      await flushSettlements();
      await initialize();
    }
    const config = limits();
    const period = periodAt(Date.now(), config.cycleStartDay);
    let held = [...pending.values()].reduce((total, item) => checkedAmount(total + item.amount), 0);
    let cycle = await read(bucketKey("cycle", period.cycle), writer);
    if (reconciledCycle !== period.cycle || !initialized) {
      const dayPrefix = `${prefix}day:`;
      const overlapPrefix = `${prefix}overlap:`;
      const inCycle = (day: string) => day >= period.cycle && day <= period.day;
      let dayTotal = 0;
      let overlaps = 0;
      for (const entry of await inventory(writer, () => store.entries())) {
        if (!initialized && entry.key.startsWith(`${prefix}pending:`)) {
          if (!pending.has(entry.key)) {
            held = checkedAmount(held + checkedAmount(entry.value));
          }
        } else if (entry.key.startsWith(dayPrefix)) {
          const day = entry.key.slice(dayPrefix.length);
          if (inCycle(day)) {
            dayTotal = checkedAmount(dayTotal + checkedAmount(entry.value));
          }
        } else if (entry.key.startsWith(overlapPrefix)) {
          const [startDay, completionDay] = entry.key.slice(overlapPrefix.length).split(":");
          if (startDay && completionDay && inCycle(startDay) && inCycle(completionDay)) {
            overlaps = checkedAmount(overlaps + checkedAmount(entry.value));
          }
        }
      }
      const cycleFromDays = checkedAmount(dayTotal - overlaps);
      if (cycleFromDays > cycle) {
        cycle = cycleFromDays;
        if (mode === "admission") {
          await store.register(bucketKey("cycle", period.cycle), cycle);
        }
      }
      if (mode === "admission") {
        reconciledCycle = period.cycle;
      }
    }
    return {
      config,
      period,
      held,
      day: checkedAmount((await read(bucketKey("day", period.day), writer)) + held),
      cycle: checkedAmount(cycle + held),
      dailyLimit: Math.floor(config.dailyUsd * MICRO_USD),
      monthlyLimit: Math.floor(config.monthlyUsd * MICRO_USD),
    };
  };
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  const refusal = (view: Snapshot, amount: number, inclusive = false) => {
    const dayExceeded = inclusive
      ? view.day + amount > view.dailyLimit
      : view.day + amount >= view.dailyLimit;
    const cycleExceeded = inclusive
      ? view.cycle + amount > view.monthlyLimit
      : view.cycle + amount >= view.monthlyLimit;
    if (!dayExceeded && !cycleExceeded) {
      return undefined;
    }
    const until = Math.max(
      dayExceeded ? view.period.dayEnd : 0,
      cycleExceeded ? view.period.cycleEnd : 0,
    );
    const reason = cycleExceeded
      ? `billing-cycle budget of $${view.config.monthlyUsd}`
      : `daily budget of $${view.config.dailyUsd}`;
    return new XBudgetExceededError(
      `X API ${reason} reached; resumes at ${new Date(until).toISOString().replace(":00.000Z", "Z")}`,
      until,
    );
  };
  const updateNotice = (view: Snapshot) => {
    const error = refusal(view, refusedAmount, refusedAmount > 0);
    const notice = refusedAmount
      ? error
      : refusal({ ...view, day: view.day - view.held, cycle: view.cycle - view.held }, 0);
    if (warnedUntil !== undefined && (Date.now() >= warnedUntil || !notice)) {
      logger.info("X API budget reset; paid requests may resume");
      warnedUntil = undefined;
    }
    if (!error) {
      refusedAmount = 0;
    } else if (notice && warnedUntil === undefined) {
      warnedUntil = notice.exhaustedUntil;
      logger.warn(notice.message);
    }
    return error;
  };
  const hold = async (amount: number, period: Period) => {
    checkedAmount(amount);
    const reservation: Pending = {
      key: `${prefix}pending:${period.day}:${period.cycle}:${randomUUID()}`,
      amount,
      day: period.day,
      cycle: period.cycle,
    };
    await store.register(reservation.key, amount);
    pending.set(reservation.key, reservation);
    notify();
    return reservation;
  };
  const reserve = async (amount: number) => {
    checkedAmount(amount);
    const view = await snapshot();
    updateNotice(view);
    const error = amount ? refusal(view, amount, true) : undefined;
    if (error) {
      refusedAmount = Math.max(refusedAmount, amount);
      updateNotice(view);
      throw error;
    }
    return hold(amount, view.period);
  };
  const refreshNotice = async () => {
    try {
      updateNotice(await snapshot("notice"));
    } catch (error) {
      if (!(error instanceof SpendReadUnavailable)) {
        throw error;
      }
    }
    notify();
  };
  const api = {
    async reserve(microUsd: number) {
      const reservation = await serialized(() => reserve(microUsd));
      let settled = false;
      return {
        settle: (actualMicroUsd: number) =>
          serialized(async () => {
            if (settled) {
              return;
            }
            checkedAmount(actualMicroUsd);
            settled = true;
            await settlePending(reservation, actualMicroUsd);
            await refreshNotice();
          }),
      };
    },
    charge: (microUsd: number) => {
      const receivedAt = Date.now();
      return serialized(async () => {
        const reservation = await hold(microUsd, periodAt(receivedAt, limits().cycleStartDay));
        await settlePending(reservation, microUsd);
        await refreshNotice();
      });
    },
    status: () =>
      serialized(async () => {
        const view = await snapshot("status");
        const exhausted = updateNotice(view);
        const dollars = (amount: number) => Math.round(amount / 10_000) / 100;
        return {
          dayUsd: dollars(view.day),
          cycleUsd: dollars(view.cycle),
          dailyLimitUsd: dollars(view.dailyLimit),
          monthlyLimitUsd: dollars(view.monthlyLimit),
          cycleStart: view.period.cycle,
          ...(exhausted
            ? { exhaustedUntil: new Date(exhausted.exhaustedUntil).toISOString() }
            : {}),
        };
      }),
    streamResumeAt: () =>
      serialized(async () => {
        const view = await snapshot();
        updateNotice(view);
        return refusal(view, X_STREAM_HEADROOM_MICRO_USD, true)?.exhaustedUntil;
      }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    api,
    failed: () => failure !== undefined,
    update(nextRuntime: SpendRuntime, nextLimits: () => XCostLimits) {
      limits = nextLimits;
      logger = nextRuntime.logging.getChildLogger({ channel: "x", accountId });
      if (state !== nextRuntime.state) {
        store = openStore(nextRuntime);
        state = nextRuntime.state;
      }
    },
    async close() {
      failure = new Error("X spend owner closed; pending reservations retained for recovery");
      materializeErrorStack(failure);
      await tail;
    },
  };
}

export function openXSpend(runtime: SpendRuntime, accountId: string, getLimits: () => XCostLimits) {
  const key = JSON.stringify([runtime.state.resolveStateDir(), accountId]);
  let owner = owners.get(key);
  if (!owner || owner.failed()) {
    owner = createSpendOwner(runtime, accountId, getLimits);
    owners.set(key, owner);
  } else {
    owner.update(runtime, getLimits);
  }
  return owner.api;
}

export type XSpend = ReturnType<typeof openXSpend>;
