import { describe, expect, it } from "vitest";
import { resolveCronDeliveryPlan } from "../delivery-plan.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import type { CronDelivery, CronDeliveryPatch } from "../types.js";
import { clearRetargetedCronDeliveryAccount, mergeCronDelivery } from "./delivery-merge.js";

function plan(delivery: CronDelivery | undefined) {
  return resolveCronDeliveryPlan(makeCronJob(delivery ? { delivery } : {}));
}

function retarget(existing: CronDelivery, patch: CronDeliveryPatch) {
  const delivery = mergeCronDelivery(existing, patch, "announce");
  const cleared = clearRetargetedCronDeliveryAccount(
    delivery,
    patch,
    plan(existing),
    plan(delivery),
  );
  return { delivery, cleared };
}

describe("clearRetargetedCronDeliveryAccount", () => {
  it("clears the account of a muted route when delivery resumes on another channel", () => {
    const { delivery, cleared } = retarget(
      { mode: "none", channel: "telegram", to: "123456789", accountId: "tg-reports" },
      { mode: "announce", channel: "slack", to: "channel:C123" },
    );

    expect(cleared).toBe(true);
    expect(delivery).toEqual({
      mode: "announce",
      channel: "slack",
      to: "channel:C123",
      accountId: undefined,
    });
  });

  it("keeps the account when a muted route resumes on its own channel", () => {
    const { delivery, cleared } = retarget(
      { mode: "none", channel: "telegram", to: "123456789", accountId: "tg-reports" },
      { mode: "announce", to: "987654321" },
    );

    expect(cleared).toBe(false);
    expect(delivery?.accountId).toBe("tg-reports");
  });

  it("keeps an account the edit selects explicitly", () => {
    const { delivery, cleared } = retarget(
      { mode: "none", channel: "telegram", to: "123456789", accountId: "tg-reports" },
      { mode: "announce", channel: "slack", to: "channel:C123", accountId: "slack-reports" },
    );

    expect(cleared).toBe(false);
    expect(delivery?.accountId).toBe("slack-reports");
  });
});
