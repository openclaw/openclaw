import {
  monotonicDeadlineAfter,
  monotonicNow,
  remainingMonotonicMs,
} from "../../../../src/shared/monotonic-time.ts";
import { scheduleAbsoluteDeadline } from "../../../../src/utils/absolute-deadline.ts";
import { resolveGatewayReadRetryDelayMs } from "../gateway-availability.ts";
import { isRetryableGatewayReadError } from "../gateway-errors.ts";
import type { SessionWindowExpiry } from "./session-requests.ts";

const SESSION_EVENT_REFRESH_DEBOUNCE_MS = 5_000;
const SESSION_EVENT_REFRESH_MAX_INTERVAL_MS = 15_000;

type SessionEventRefreshCoordinatorOptions = {
  active: boolean;
  refresh: (isCurrent: () => boolean) => Promise<void>;
};

export function createSessionEventRefreshCoordinator({
  active: initialActive,
  refresh,
}: SessionEventRefreshCoordinatorOptions) {
  let active = initialActive;
  let timer: ReturnType<typeof setTimeout> | 0 = 0;
  let nextAllowed = 0;
  let pending: object | null = null;
  let revision = 0;
  let queued = false;
  let quietUntil = 0;
  let burstDeadline = 0;
  let retryAt: number | null = null;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let windowExpiry: number | undefined;
  let armedWindowDeadline = Infinity;
  let windowWake: { queued: boolean; retryAt: number | null; dueAt: number } | undefined;
  let windowRead: object | undefined;
  let cancelWindowExpiry: (() => void) | undefined;
  const needsRefresh = () => queued || (!windowRead && windowWake?.queued);

  const clearTimer = () => {
    clearTimeout(timer);
    timer = 0;
  };

  const arm = (debounce = true) => {
    if (!active || pending || !needsRefresh() || timer) {
      return;
    }
    const delay = debounce ? SESSION_EVENT_REFRESH_DEBOUNCE_MS * (1 - 0.2 * Math.random()) : 0;
    timer = setTimeout(
      start,
      retryAt !== null
        ? Math.max(0, remainingMonotonicMs(retryAt))
        : Math.max(
            delay,
            remainingMonotonicMs(
              Math.max(nextAllowed, windowWake?.retryAt ?? 0, windowWake?.queued ? 0 : quietUntil),
            ),
          ),
    );
  };

  const start = () => {
    clearTimer();
    if (!active || pending || !needsRefresh()) {
      return;
    }
    if (retryAt === null && !windowWake?.queued && remainingMonotonicMs(quietUntil) > 0) {
      arm(false);
      return;
    }
    const event = queued;
    const wake = windowWake;
    if (wake) {
      wake.queued = false;
    }
    queued = false;
    quietUntil = burstDeadline = 0;
    retryAt = null;
    const request = {};
    pending = request;
    const started = monotonicNow();
    const requestRevision = revision;
    void refresh(
      () => pending === request && requestRevision === revision && (event || wake === windowWake),
    )
      .catch(() => {})
      .finally(() => {
        if (pending !== request) {
          return;
        }
        pending = null;
        const elapsed = monotonicNow() - started;
        nextAllowed = monotonicDeadlineAfter(
          Math.min(
            SESSION_EVENT_REFRESH_MAX_INTERVAL_MS,
            Math.max(SESSION_EVENT_REFRESH_DEBOUNCE_MS, 3 * elapsed),
          ),
        );
        arm();
      });
  };

  const absorb = () => {
    clearTimeout(fallback);
    fallback = undefined;
    revision += 1;
    clearTimer();
    queued = false;
    quietUntil = burstDeadline = 0;
    retryAt = null;
  };
  const acceptWindowExpiry = (receipt: SessionWindowExpiry | null | undefined, append = false) => {
    const next = receipt?.at;
    const crossed = receipt && receipt.sampledAt > receipt.at;
    const deadline = receipt
      ? monotonicDeadlineAfter(Math.max(0, receipt.at - receipt.sampledAt + 1))
      : Infinity;
    if (
      (next === windowExpiry &&
        (!crossed || armedWindowDeadline === Infinity || deadline >= armedWindowDeadline)) ||
      (append && (windowWake || deadline >= armedWindowDeadline))
    ) {
      return;
    }
    if (windowWake && !queued) {
      clearTimer();
    }
    windowWake = undefined;
    cancelWindowExpiry?.();
    cancelWindowExpiry = undefined;
    windowExpiry = next;
    armedWindowDeadline = deadline;
    if (next !== undefined) {
      cancelWindowExpiry = scheduleAbsoluteDeadline(
        deadline,
        () => {
          armedWindowDeadline = Infinity;
          windowWake = { queued: true, retryAt: null, dueAt: deadline };
          arm(false);
        },
        monotonicNow,
      );
    }
  };
  const reset = () => {
    absorb();
    acceptWindowExpiry(null);
    windowWake = undefined;
    windowRead = undefined;
    pending = null;
    nextAllowed = 0;
  };

  return {
    acceptWindowExpiry,
    beginWindowRead(issuedAt: number, isCurrent: () => boolean, append: boolean) {
      const request = {};
      windowRead = request;
      const wake = !append && windowWake && issuedAt >= windowWake.dueAt ? windowWake : undefined;
      const cutoff = windowExpiry;
      if (wake) {
        windowWake = undefined;
      } else if (windowWake) {
        windowWake.queued = true;
      }
      return (error?: unknown) => {
        if (windowRead !== request) {
          return;
        }
        windowRead = undefined;
        if (
          wake?.retryAt === null &&
          cutoff === windowExpiry &&
          isCurrent() &&
          isRetryableGatewayReadError(error, "sessions.list")
        ) {
          windowWake = {
            ...wake,
            queued: true,
            retryAt: monotonicDeadlineAfter(resolveGatewayReadRetryDelayMs(error)),
          };
        }
        if (windowWake?.queued) {
          arm(false);
        }
      };
    },
    wake() {
      windowWake ??= { queued: true, retryAt: null, dueAt: monotonicNow() };
      windowWake.queued = true;
      arm(false);
    },
    scheduleFallback() {
      fallback ??= setTimeout(() => {
        fallback = undefined;
        queued = true;
        arm();
      }, 60_000);
    },
    scheduleRetry(delayMs: number) {
      retryAt = monotonicDeadlineAfter(delayMs);
      queued = true;
      clearTimer();
      arm(false);
    },
    schedule({ waitForQuiet = false } = {}) {
      if (waitForQuiet && (!queued || burstDeadline > 0)) {
        const now = monotonicNow();
        burstDeadline ||= now + SESSION_EVENT_REFRESH_MAX_INTERVAL_MS;
        quietUntil = Math.min(burstDeadline, now + SESSION_EVENT_REFRESH_DEBOUNCE_MS);
      } else if (!waitForQuiet && quietUntil) {
        quietUntil = burstDeadline = 0;
        clearTimer();
      }
      queued = true;
      arm();
    },
    setActive(next: boolean, markDirty = false) {
      active = next;
      if (next) {
        arm(false);
        return;
      }
      queued ||= markDirty;
      clearTimer();
    },
    absorb,
    reset,
    dispose: reset,
  };
}
