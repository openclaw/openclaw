import { afterEach, describe, expect, it, vi } from "vitest";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import { createServiceChildCleanupDeadline } from "./service-child-cleanup-deadline.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("service-child cleanup deadline", () => {
  it(
    "escalates from ordinary cleanup expiry even without a shutdown budget",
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
      deadline.begin();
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
