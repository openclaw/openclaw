import { afterEach, describe, expect, it, vi } from "vitest";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import {
  getProcessCleanupBudget,
  runWithProcessCleanupBudget,
} from "./cleanup-budget.js";
import { createServiceChildCleanupDeadline } from "./service-child-cleanup-deadline.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("service-child cleanup deadline", () => {
  it(
    "keeps the ordinary no-budget window to a single expiry without in-window escalation",
    { timeout: GRACEFUL_CANCEL_TIMEOUT_MS * 2 },
    async () => {
      // P1: the ordinary (no shutdown budget) deadline must keep main's
      // behaviour — one expiry callback at the full window, no soft/hard
      // escalation timers inside it. A closing receipt at 4s of 5s must
      // still be able to settle; group escalation happens at expiry in the
      // relay host's bounded extinction join, not here.
      const forced: boolean[] = [];
      let expired = 0;
      const deadline = createServiceChildCleanupDeadline({
        enabled: () => true,
        expire: () => {
          expired++;
        },
        force: (hard) => {
          forced.push(hard);
        },
      });
      deadline.begin();
      await new Promise((resolve) => setTimeout(resolve, GRACEFUL_CANCEL_TIMEOUT_MS / 2));
      expect(expired).toBe(0);
      expect(forced).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, GRACEFUL_CANCEL_TIMEOUT_MS / 2 + 500));
      expect(expired).toBe(1);
      expect(forced).toEqual([]);
      deadline.clear();
    },
  );

  it(
    "escalates within the window only when a shutdown budget is supplied",
    { timeout: GRACEFUL_CANCEL_TIMEOUT_MS * 2 },
    async () => {
      const forced: boolean[] = [];
      let expired = 0;
      const deadline = createServiceChildCleanupDeadline({
        enabled: () => true,
        expire: () => {
          expired++;
        },
        force: (hard) => {
          forced.push(hard);
        },
      });
      runWithProcessCleanupBudget(
        { deadline: GRACEFUL_CANCEL_TIMEOUT_MS, warn: vi.fn() },
        () => deadline.begin(getProcessCleanupBudget()),
      );
      await new Promise((resolve) => setTimeout(resolve, GRACEFUL_CANCEL_TIMEOUT_MS + 500));
      expect(expired).toBe(1);
      expect(forced).toEqual([false, true]);
      deadline.clear();
    },
  );

  it(
    "never escalates a disabled deadline",
    { timeout: GRACEFUL_CANCEL_TIMEOUT_MS * 2 },
    async () => {
      const forced: boolean[] = [];
      let expired = 0;
      const deadline = createServiceChildCleanupDeadline({
        enabled: () => false,
        expire: () => {
          expired++;
        },
        force: (hard) => {
          forced.push(hard);
        },
      });
      deadline.begin();
      await new Promise((resolve) => setTimeout(resolve, GRACEFUL_CANCEL_TIMEOUT_MS + 500));
      expect(expired).toBe(0);
      expect(forced).toEqual([]);
      deadline.clear();
    },
  );
});
