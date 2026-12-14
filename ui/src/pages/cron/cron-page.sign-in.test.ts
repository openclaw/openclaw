import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { afterEach, expect, it } from "vitest";
import * as dom from "./cron-assertions.test-support.ts";
import * as harness from "./cron-page.test-support.tsx";
import { cronRpc, mountCronPage } from "./cron-rpc.test-support.ts";
import { scheduledJob } from "./view.test-support.ts";

afterEach(() => document.body.replaceChildren());

it("explains refused Resume and Save actions without exposing request syntax or Markdown", async () => {
  const job = scheduledJob("paused-job", { enabled: false });
  let details: { code: string } | undefined = { code: "automation-edit-sign-in" };
  const request = cronRpc({
    "cron.list": () => harness.cronListResponse([job]),
    "cron.update": () => {
      throw new GatewayProtocolRequestError({
        code: "INVALID_REQUEST",
        message:
          "invalid cron.update params: I did not change this automation. [Learn more](https://docs.openclaw.ai/)",
        details,
      });
    },
  });
  const { page } = mountCronPage(request);
  await harness.editJob(page, job.id);
  const toggle = '[data-test-id="cron-toggle-enabled"] input';
  dom.click(page, toggle);
  await harness.waitForCronPage(() =>
    expect(dom.text(page, ".callout.danger")).toBe(
      "The automation remains paused because its sign-in cannot be confirmed; choose Edit with the account and device that authorized it, or follow the recovery steps for another device. Learn more",
    ),
  );
  expect(page.querySelector<HTMLInputElement>(toggle)?.checked).toBe(false);
  expect(page.cron.cronEditingJob?.enabled).toBe(false);
  expect(dom.attribute(page, ".callout.danger a", "href")).toBe(
    "https://docs.openclaw.ai/automation/cron-jobs/troubleshooting#editing-an-automation-from-chat",
  );
  details = { code: "automation-host-sandbox-required" };
  dom.click(page, dom.testId("cron-submit"));
  await harness.waitForCronPage(() =>
    expect(dom.text(page, ".callout.danger")).toMatch(
      /requires a sandbox.*agent.*sandboxed session/i,
    ),
  );
  expect(dom.attribute(page, ".callout.danger a", "href")).toBe(
    "https://docs.openclaw.ai/automation/cron-jobs/payloads#command-payloads",
  );
  details = undefined;
  dom.click(page, toggle);
  await harness.waitForCronPage(() =>
    expect(dom.text(page, ".callout.danger")).toContain("invalid cron.update params:"),
  );
  expect(page.querySelector(".callout.danger a")).toBeNull();
});
