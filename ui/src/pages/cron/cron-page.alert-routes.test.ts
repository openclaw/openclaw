import { expect, it, vi } from "vitest";
import type { CronUpdateParams } from "../../../../packages/gateway-protocol/src/schema/cron.types.js";
import { cronListResponse, heldJob, waitForCronPage } from "./cron-page.test-support.tsx";
import { cronRpc, mountCronPage } from "./cron-rpc.test-support.ts";
import { scheduledJob } from "./view.test-support.ts";

it.each([
  ["failureAlert", "topic"],
  ["failureDestination", "topic"],
  ["failureAlert", "account"],
  ["failureDestination", "account"],
  ["failureAlert", "retyped"],
  ["failureAlert", "pinned"],
  ["failureAlert", "both accounts"],
  ["failureDestination", "replacement"],
])("saves only changed %s routing when moving a report (%s)", async (route, field) => {
  const alert =
    field === "topic"
      ? { threadId: 41 }
      : {
          accountId: "slack-alerts",
          ...(field === "pinned" ? { channel: "slack" } : {}),
          ...(field === "both accounts" ? { threadId: 41 } : {}),
        };
  const report =
    field === "topic"
      ? { channel: "telegram", to: "-1001111111111", threadId: 33 }
      : { channel: "slack", to: "channel:C123" };
  const row = scheduledJob("digest", {
    delivery: {
      mode: "announce",
      ...report,
      accountId: field === "both accounts" ? "slack-reports" : undefined,
      failureDestination: route === "failureDestination" ? alert : undefined,
    },
    failureAlert: route === "failureAlert" ? { after: 1, ...alert } : undefined,
  });
  const update = vi.fn((_params?: unknown) => row);
  const request = cronRpc({
    "cron.list": () => cronListResponse([row]),
    "cron.update": update,
  });
  const { page } = mountCronPage(request, { render: false });
  try {
    page.selectJob(await heldJob(page, row.id), null, true);
    page.patchForm({
      deliveryChannel: "telegram",
      deliveryTo: "-1002222222222",
      deliveryThreadId: 77,
    });
    if (route === "failureAlert") {
      expect(page.cron.cronForm.failureAlertAccountId).toBe(
        field === "pinned" ? "slack-alerts" : "",
      );
    }
    if (field === "retyped") {
      page.patchForm({ failureAlertAccountId: "slack-alerts" });
    }
    if (field === "replacement") {
      page.patchForm({ deliveryFailureDestination: { ...alert, threadId: 88 } });
    }
    page.submitForm();
    await waitForCronPage(() => expect(update).toHaveBeenCalledOnce());
    const wire = JSON.stringify(update.mock.calls[0]?.[0]);
    const { patch }: CronUpdateParams = JSON.parse(wire);
    expect(patch.delivery).toMatchObject({
      channel: "telegram",
      to: "-1002222222222",
      threadId: 77,
    });
    if (field === "both accounts") {
      expect(patch.delivery?.accountId).toBeNull();
    }
    if (field === "replacement") {
      expect(patch.delivery?.failureDestination).toEqual({ threadId: 88 });
    } else {
      expect(patch.delivery).not.toHaveProperty("failureDestination");
    }
    if (route === "failureAlert") {
      expect(patch.failureAlert).toEqual(
        field === "retyped" ? { after: 1, accountId: "slack-alerts" } : { after: 1 },
      );
    }
  } finally {
    page.remove();
  }
});

it.each([false, true])(
  "restores accounts on returning to the saved channel (explicit replacements: %s)",
  async (replace) => {
    const row = scheduledJob("digest", {
      delivery: { mode: "announce", channel: "slack", to: "channel:C123", accountId: "report" },
      failureAlert: { after: 1, accountId: "alerts" },
    });
    const update = vi.fn((_params?: unknown) => row);
    const { page } = mountCronPage(
      cronRpc({ "cron.list": () => cronListResponse([row]), "cron.update": update }),
      { render: false },
    );
    try {
      page.selectJob(await heldJob(page, row.id), null, true);
      page.patchForm({ deliveryChannel: "telegram" });
      expect(page.cron.cronForm).toMatchObject({
        deliveryAccountId: "",
        failureAlertAccountId: "",
      });
      const accounts = { deliveryAccountId: "new-report", failureAlertAccountId: "new-alerts" };
      page.patchForm({ deliveryChannel: "slack", ...(replace ? accounts : {}) });
      expect
        .soft(page.cron.cronForm)
        .toMatchObject(
          replace ? accounts : { deliveryAccountId: "report", failureAlertAccountId: "alerts" },
        );
      page.submitForm();
      await waitForCronPage(() => expect(update).toHaveBeenCalledOnce());
      const wire = JSON.stringify(update.mock.calls[0]?.[0]);
      const { patch }: CronUpdateParams = JSON.parse(wire);
      expect.soft(patch.delivery?.accountId).toBe(replace ? "new-report" : "report");
      expect(patch.failureAlert).toEqual(
        replace ? { after: 1, accountId: "new-alerts" } : { after: 1 },
      );
    } finally {
      page.remove();
    }
  },
);
