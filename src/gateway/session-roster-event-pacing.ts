import { performance } from "node:perf_hooks";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";

const ROSTER_WINDOW_MS = 200;
const MAX_ROSTER_WINDOWS = 256;
const log = createSubsystemLogger("gateway/session-roster");

type Receipt = {
  event: "session.message" | "sessions.changed";
  payload: Record<string, unknown>;
};
export type SessionRosterRefresh = (takeLatest: () => Receipt | undefined) => Promise<void>;
type Window = {
  deadline: number;
  barrier: string;
  latest?: Receipt;
  refresh?: SessionRosterRefresh;
  work?: Promise<void>;
};

export function createSessionRosterEventPacing() {
  const windows = new Map<string | symbol, Window>();
  const active = new Set<Promise<void>>();
  let wake: ReturnType<typeof setTimeout> | undefined;
  let closing = false;

  function schedule() {
    if (wake || closing) {
      return;
    }
    for (const next of windows.values()) {
      if (!next.work) {
        wake = runOutsideAsyncWorkScope(() =>
          setTimeout(flushDue, Math.max(0, next.deadline - performance.now())).unref(),
        );
        return;
      }
    }
  }

  function flushDue() {
    clearTimeout(wake);
    wake = undefined;
    const now = performance.now();
    for (const [key, window] of windows) {
      if (!closing && window.deadline > now) {
        break;
      }
      if (window.work) {
        continue;
      }
      const refresh = window.refresh;
      if (!refresh) {
        windows.delete(key);
        continue;
      }
      const work = runOutsideAsyncWorkScope(() =>
        refresh(() => {
          if (windows.get(key) !== window) {
            return undefined;
          }
          windows.delete(key);
          if (!closing) {
            windows.set(key, {
              deadline: performance.now() + ROSTER_WINDOW_MS,
              barrier: window.barrier,
            });
            schedule();
          }
          return window.latest;
        }),
      )
        .catch((error: unknown) => {
          log.warn(`Session roster refresh failed: ${formatErrorMessage(error)}`);
        })
        .finally(() => {
          active.delete(work);
          if (windows.get(key) === window) {
            windows.delete(key);
          }
        });
      active.add(work);
      window.work = work;
    }
    schedule();
  }

  return {
    offer(key: string | symbol, barrier: string, receipt: Receipt, refresh: SessionRosterRefresh) {
      if (closing) {
        windows.delete(key);
        return false;
      }
      const window = windows.get(key);
      if (window?.barrier === barrier) {
        window.latest = receipt;
        window.refresh ??= refresh;
        return true;
      }
      windows.delete(key);
      if (windows.size + active.size < MAX_ROSTER_WINDOWS) {
        windows.set(key, { deadline: performance.now() + ROSTER_WINDOW_MS, barrier });
        schedule();
      }
      return false;
    },
    supersede(key: string | symbol) {
      windows.delete(key);
    },
    close() {
      closing = true;
      flushDue();
      if (active.size > 0) {
        return Promise.all(active).then(() => undefined);
      }
      return undefined;
    },
  };
}
