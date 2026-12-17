import { expect, it } from "vitest";
import { createRetryController } from "./failover-retry-controller.test-support.js";

it.each([true, false])(
  "retains the third account only when no usable model backup remains (final=%s)",
  async (isFinalFallbackAttempt) => {
    const accounts = ["primary-a", "primary-b", "primary-c"];
    let selected = 0;
    const controller = createRetryController({
      fallbackConfigured: true,
      runParams: { isFinalFallbackAttempt },
      runtime: {
        advanceAttemptAuthProfile: async () => {
          if (selected + 1 === accounts.length) {
            return false;
          }
          selected += 1;
          return true;
        },
      },
    });
    const context = {
      failoverProvider: "account-recovery-fixture",
      failoverModel: "primary",
      logFallbackDecision: () => {},
    };
    expect(await controller.advanceAuthProfile("rate_limit", context)).toBe(true);
    expect(accounts[selected]).toBe("primary-b");
    const next = controller.advanceAuthProfile("rate_limit", context);
    if (isFinalFallbackAttempt) {
      expect(await next).toBe(true);
      expect(accounts[selected]).toBe("primary-c");
      expect(await controller.advanceAuthProfile("rate_limit", context)).toBe(false);
    } else {
      await expect(next).rejects.toMatchObject({ reason: "rate_limit", status: 429 });
      expect(accounts[selected]).toBe("primary-b");
    }
  },
);
