import { expect, it } from "vitest";
import type { CronJob } from "../api/types.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  cronJob,
  cronRuns,
  cronSidebarFeatureMethods,
  openAutomation,
  singleJobRunHistoryResponses,
} from "./cron-fixtures.test-support.ts";
import { captureUiProof } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI automation review offers",
  startServerBeforeBrowser: true,
});

const DISK_SCRIPT = [
  'const { exitCode, aggregated } = await exec({ command: "cat disk.txt" });',
  'if (exitCode !== 0) throw new Error("cat disk.txt failed");',
  "const usage = Number(aggregated.trim());",
  "return usage >= 85 ? { notify: `Disk usage is ${usage}%.` } : {};",
].join("\n");

function reviewedJob(offer: NonNullable<NonNullable<CronJob["state"]["review"]>["offer"]>) {
  return cronJob("disk-check", "Disk check", {
    agentId: "main",
    sessionTarget: "isolated",
    configRevision: "disk-check-1",
    payload: {
      kind: "agentTurn",
      message:
        "Run `cat disk.txt`. If it is 85 or more, reply with the usage. Otherwise stay quiet.",
      toolsAllow: ["exec"],
    },
    state: { review: { reviewedAtMs: Date.now(), configRevision: "disk-check-1", offer } },
  });
}

const offers = [
  {
    kind: "script",
    button: "Switch to script",
    offer: {
      kind: "script" as const,
      script: DISK_SCRIPT,
      reason: "Every run reads one file and compares one number, so a script can do it.",
      tokensPerRun: 41_829,
    },
    payload: { kind: "script", script: DISK_SCRIPT },
  },
  {
    kind: "prompt",
    button: "Use new instructions",
    offer: {
      kind: "prompt" as const,
      message: "Read disk.txt once. If usage is 85% or more, reply exactly “Disk usage is N%.”",
      reason:
        "Runs re-read the file and varied their wording; one read and a fixed reply are enough.",
    },
    payload: {
      kind: "agentTurn",
      message: "Read disk.txt once. If usage is 85% or more, reply exactly “Disk usage is N%.”",
    },
  },
];

suite.define(() => {
  it.each(offers)("applies a $kind offer from the automation's runs", async (entry) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const job = reviewedJob(entry.offer);
      const gateway = await installMockGateway(page, {
        featureMethods: [...cronSidebarFeatureMethods, "cron.status", "cron.update"],
        methodResponses: {
          ...singleJobRunHistoryResponses(job, cronRuns([]).entries, `review-${entry.kind}`),
        },
      });
      await page.goto(suite.server.baseUrl + "cron");
      await openAutomation(page, job.id);
      const card = page.locator('[data-test-id="cron-review-offer"]');
      await card.waitFor({ state: "visible" });
      await expect.poll(() => card.textContent()).toContain(entry.offer.reason);
      await card.locator("summary").click();
      await expect
        .poll(() => card.locator("pre").textContent())
        .toBe(entry.offer.kind === "script" ? entry.offer.script : entry.offer.message);
      await captureUiProof(suite, page, `review-offer-${entry.kind}.png`, page.locator(".shell"), [
        card,
      ]);
      await gateway.deferNext("cron.update");
      await card.getByRole("button", { name: entry.button }).click();
      const update = await gateway.waitForRequest("cron.update");
      expect(update.params).toMatchObject({ id: job.id, patch: { payload: entry.payload } });
    });
  });

  it("hides the offer for this visit when the user picks not now", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const job = reviewedJob(offers[0]!.offer);
      const gateway = await installMockGateway(page, {
        featureMethods: [...cronSidebarFeatureMethods, "cron.status", "cron.update"],
        methodResponses: singleJobRunHistoryResponses(job, [], "review-dismiss"),
      });
      await page.goto(suite.server.baseUrl + "cron");
      await openAutomation(page, job.id);
      const card = page.locator('[data-test-id="cron-review-offer"]');
      await card.getByRole("button", { name: "Not now" }).click();
      await card.waitFor({ state: "detached" });
      expect(await gateway.getRequests("cron.update")).toHaveLength(0);
    });
  });
});
