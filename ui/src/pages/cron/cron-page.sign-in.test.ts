import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { afterEach, expect, it } from "vitest";
import * as dom from "./cron-assertions.test-support.ts";
import * as harness from "./cron-page.test-support.tsx";
import { cronRpc, mountCronPage } from "./cron-rpc.test-support.ts";
import { scheduledJob } from "./view.test-support.ts";

afterEach(() => document.body.replaceChildren());

it("keeps each concurrent Resume refusal with its own recovery link", async () => {
  const brief = scheduledJob("brief", { name: "Morning brief", enabled: false });
  const notes = scheduledJob("notes", { name: "Weekly notes", enabled: false });
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const responses = [first, second];
  const { page } = mountCronPage(
    cronRpc({
      "cron.list": () => harness.cronListResponse([brief, notes]),
      "cron.update": () => responses.shift()!.promise,
    }),
  );
  const toggle = '[data-test-id="cron-toggle-enabled"] input';
  await harness.openJob(page, brief.id);
  (await dom.waitForElement(page, toggle)).click();
  await harness.openJob(page, notes.id);
  dom.click(page, toggle);
  const refusal = (code: string) =>
    new GatewayProtocolRequestError({
      code: "INVALID_REQUEST",
      message: "Resume refused",
      details: { code },
    });
  first.reject(refusal("automation-edit-sign-in"));
  second.reject(refusal("automation-host-sandbox-required"));
  await harness.waitForCronPage(() => {
    const alerts = page.querySelectorAll(".callout.danger");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]?.textContent).toMatch(/Morning brief: .*sign-in/);
    expect(alerts[0]?.querySelector("a")?.href).toBe(
      "https://docs.openclaw.ai/automation/cron-jobs/troubleshooting#editing-an-automation-from-chat",
    );
    expect(alerts[1]?.textContent).toMatch(/^This command .*saved permissions require a sandbox/);
    expect(alerts[1]?.querySelector("a")?.href).toBe(
      "https://docs.openclaw.ai/automation/cron-jobs/payloads#command-payloads",
    );
  });
});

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
      /saved permissions require a sandbox.*agent.*sandboxed session/i,
    ),
  );
  expect(dom.attribute(page, ".callout.danger a", "href")).toBe(
    "https://docs.openclaw.ai/automation/cron-jobs/payloads#command-payloads",
  );
  for (const [code, remedy] of [
    ["automation-agent-mismatch", /another agent.*original agent/i],
    ["automation-owner-enable-required", /ask the automation.s owner to enable it/i],
    ["invitation-ended", /access.*session.*session owner to invite you again/i],
    ["session-send-required", /session owner to let you send messages again/i],
  ] as const) {
    details = { code };
    dom.click(page, toggle);
    await harness.waitForCronPage(() => expect(dom.text(page, ".callout.danger")).toMatch(remedy));
    expect(dom.text(page, ".callout.danger")).not.toMatch(/cron.update|sign-in|device/i);
    expect(page.querySelector(".callout.danger a")).toBeNull();
  }
  details = undefined;
  dom.click(page, toggle);
  await harness.waitForCronPage(() =>
    expect(dom.text(page, ".callout.danger")).toContain("invalid cron.update params:"),
  );
  expect(page.querySelector(".callout.danger a")).toBeNull();
});
