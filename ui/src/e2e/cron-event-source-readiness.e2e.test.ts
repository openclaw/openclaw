import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { configSnapshot } from "./config-composer-fixtures.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  chooseScheduleKind,
  cronJob,
  cronList,
  cronRuns,
  cronSidebarFeatureMethods,
  editAutomation,
} from "./cron-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Automation event source readiness",
  startServerBeforeBrowser: true,
});
const config = {
  mcp: {
    servers: {
      deployments: { transport: "streamable-http", url: "https://events.example.test/mcp" },
    },
  },
};
suite.define(() => {
  it("keeps an open schema and subscription through refresh, but not across servers", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const list = "mcp.events.list";
      const status = "mcp-events.status";
      const event = {
        name: "deployment.changed",
        description: "A deployment changed status.",
        inputSchema: { type: "object" },
        payloadSchema: true,
      };
      const catalog = { serverName: "deployments", events: [event] };
      const job = cronJob("deployment-watch", "Deployment watch", {
        configRevision: "revision-one",
        sessionTarget: "isolated",
        delivery: { mode: "none" },
        payload: { kind: "agentTurn", message: "Summarize deployment changes." },
        schedule: {
          kind: "event",
          source: "mcp-events",
          options: { server: catalog.serverName, name: event.name },
        },
        state: { sourceIdentity: "source-one" },
      });
      const subscriptions = {
        subscriptions: [
          {
            jobId: job.id,
            sourceIdentity: job.state.sourceIdentity,
            serverName: catalog.serverName,
            name: event.name,
            status: "active",
            truncated: false,
          },
        ],
      };
      const gateway = await installMockGateway(page, {
        featureMethods: [...cronSidebarFeatureMethods, list, status],
        methodResponses: {
          "config.get": configSnapshot(
            {
              mcp: {
                servers: {
                  ...config.mcp.servers,
                  reviews: {
                    transport: "streamable-http",
                    url: "https://reviews.example.test/mcp",
                  },
                },
              },
            },
            "mcp-config",
          ),
          "cron.list": cronList([job], "event-edit"),
          "cron.get": job,
          "cron.runs": cronRuns([]),
          "cron.status": { enabled: true, jobs: 1, nextWakeAtMs: null },
          [list]: catalog,
          [status]: subscriptions,
        },
      });
      await page.goto(suite.server.baseUrl + "cron");
      await Promise.all([gateway.deferNext(list), gateway.deferNext(status)]);
      await editAutomation(page, job.id);
      const description = page.getByText(event.description, { exact: true });
      const schema = page.locator("summary").filter({ hasText: "View input schema" });
      const schemaBody = page.locator("details[open] pre").filter({ hasText: '"object"' });
      const active = page
        .locator('[data-test-id="cron-event-status"]')
        .getByText("active", { exact: true });
      const refresh = page.getByRole("button", { name: "Refresh events and status", exact: true });
      const save = page.locator('[data-test-id="cron-submit"]');
      await gateway.waitForRequest(list);
      await gateway.waitForRequest(status);
      expect(await schema.count()).toBe(0);
      await Promise.all([
        gateway.resolveDeferred(list, catalog),
        gateway.resolveDeferred(status, subscriptions),
      ]);
      await schema.click();
      await active.waitFor();
      const holdRefresh = async () => {
        const [catalogReads, statusReads] = await Promise.all([
          gateway.deferNext(list),
          gateway.deferNext(status),
        ]);
        await refresh.click();
        await Promise.all([
          gateway.waitForRequest(list, { after: catalogReads }),
          gateway.waitForRequest(status, { after: statusReads }),
        ]);
      };
      await holdRefresh();
      expect(await description.isVisible()).toBe(true);
      expect(await schemaBody.isVisible()).toBe(true);
      expect(await active.isVisible()).toBe(true);
      expect(await save.isDisabled()).toBe(true);
      await Promise.all([
        gateway.resolveDeferred(list, catalog),
        gateway.resolveDeferred(status, subscriptions),
      ]);
      await expect.poll(() => save.isEnabled()).toBe(true);
      expect(await schemaBody.isVisible()).toBe(true);
      // Start another read, switch the server before it answers, then return the old replies last.
      await holdRefresh();
      const other = {
        serverName: "reviews",
        events: [{ ...event, name: "review.opened", description: "A review opened." }],
      };
      await gateway.setMethodResponse(status, { subscriptions: [] });
      await gateway.deferNext(list, { serverName: "reviews" });
      await page.locator("#cron-event-server").click();
      await page.getByRole("option", { name: "reviews", exact: true }).click();
      await gateway.waitForRequest(list, { match: { serverName: "reviews" } });
      expect(await description.count()).toBe(0);
      expect(await schema.count()).toBe(0);
      expect(await active.count()).toBe(0);
      await gateway.resolveDeferred(list, other, { match: { serverName: "reviews" } });
      await page.locator("#cron-event-name").click();
      await page.getByRole("option", { name: "review.opened", exact: true }).click();
      await gateway.resolveDeferred(list, catalog, { match: { serverName: "deployments" } });
      await gateway.resolveDeferred(status, subscriptions);
      await page.getByText("A review opened.", { exact: true }).waitFor();
      expect(await description.count()).toBe(0);
      expect(await active.count()).toBe(0);
      expect(await gateway.getRequests("cron.update")).toHaveLength(0);
      expect(await gateway.getRequests("cron.add")).toHaveLength(0);
    });
  });
  it("discloses only useful catalog diagnostics and refreshes without saving", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const method = "mcp.events.list";
      const diagnostic =
        "MCP event catalog unavailable. Check the server's Events support, your account connection, and current access.";
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, method, "mcp-events.status"],
        methodResponses: {
          "config.get": configSnapshot(config, "mcp-config"),
          "cron.list": cronList([], "event-readiness"),
          "cron.runs": cronRuns([]),
          "cron.status": { enabled: true, jobs: 0, nextWakeAtMs: null },
          [method]: { __mockError: { code: "UNAVAILABLE", message: diagnostic } },
        },
      });
      await page.goto(new URL("/cron?new", suite.server.baseUrl).toString());
      await chooseScheduleKind(page, "event");
      await page.locator("#cron-event-server").click();
      await page.getByRole("option", { name: "deployments", exact: true }).click();
      const match = { serverName: "deployments" };
      await gateway.waitForRequest(method, { match });
      const alert = page.locator(".callout").filter({ hasText: /^Couldn’t load events[.]/ });
      const headline = alert.getByText("Couldn’t load events.", { exact: true });
      const disclosure = alert.locator("summary").filter({ hasText: "Show details" });
      const detail = alert.getByText(diagnostic, { exact: true });
      const refresh = page.getByRole("button", { name: "Refresh events and status", exact: true });
      await alert.waitFor();
      expect(await headline.isVisible()).toBe(true);
      expect(await page.locator("#cron-error-eventName").textContent()).toBe(
        "Couldn’t load events. Use “Refresh events and status” before saving.",
      );
      expect(await detail.isVisible()).toBe(false);
      await disclosure.press("Enter");
      await detail.waitFor();
      expect(await refresh.isEnabled()).toBe(true);
      await disclosure.press("Space");
      await detail.waitFor({ state: "hidden" });

      for (const message of [
        " ",
        "Couldn’t load events.",
        "Authorization: Bearer fixture-secret",
      ]) {
        const after = await gateway.deferNext(method);
        await refresh.click();
        await gateway.waitForRequest(method, { after, match });
        await alert.waitFor({ state: "hidden" });
        await gateway.rejectDeferred(method, { code: "UNAVAILABLE", message });
        await headline.waitFor();
        expect(await alert.textContent()).toBe("Couldn’t load events.");
        expect(await disclosure.count()).toBe(0);
      }

      const after = (await gateway.getRequests(method)).length;
      await gateway.setMethodResponse(method, {
        serverName: "deployments",
        events: [
          {
            name: "deployment.changed",
            delivery: ["webhook"],
            inputSchema: {},
            payloadSchema: true,
          },
        ],
      });
      await refresh.click();
      await gateway.waitForRequest(method, { after, match });
      await alert.waitFor({ state: "hidden" });
      await page.locator("#cron-event-name").click();
      await page.getByRole("option", { name: "deployment.changed", exact: true }).click();
      expect(await gateway.getRequests("cron.add")).toHaveLength(0);
      expect(await gateway.getRequests("cron.update")).toHaveLength(0);
    });
  });

  it("keeps setup advice for a confirmed empty server inventory", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "mcp.events.list", "mcp-events.status"],
        methodResponses: {
          "config.get": configSnapshot({}, "empty-config"),
          "cron.list": cronList([], "empty-inventory"),
          "cron.runs": cronRuns([]),
          "cron.status": { enabled: true, jobs: 0, nextWakeAtMs: null },
        },
      });
      await page.goto(new URL("/cron?new", suite.server.baseUrl).toString());
      await chooseScheduleKind(page, "event");
      await gateway.waitForRequest("config.get");
      await page
        .getByText("No enabled MCP servers yet. Add one in Settings → MCP.", { exact: true })
        .waitFor();
      expect(await gateway.getRequests("cron.add")).toHaveLength(0);
    });
  });
  it("does not suggest adding MCP servers before configuration answers", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "mcp.events.list", "mcp-events.status"],
        heldMethods: ["config.get"],
        methodResponses: {
          "cron.list": cronList([], "event-readiness"),
          "cron.runs": cronRuns([]),
          "cron.status": { enabled: true, jobs: 0, nextWakeAtMs: null },
          "config.get": configSnapshot(config, "mcp-config"),
          "mcp.events.list": { serverName: "deployments", events: [] },
          "mcp-events.status": { subscriptions: [] },
        },
      });
      await page.goto(new URL("/cron?new", suite.server.baseUrl).toString());
      await chooseScheduleKind(page, "event");
      await gateway.waitForRequest("config.get");
      const refresh = page.locator('[data-test-id="cron-events-refresh"]');
      await refresh.waitFor();
      await refresh.click();
      expect(await gateway.getRequests("config.get")).toHaveLength(1);
      const hint = page.getByText("No enabled MCP servers yet. Add one in Settings → MCP.", {
        exact: true,
      });
      expect(await hint.count()).toBe(0);
      await gateway.rejectDeferred("config.get", {
        message: "Cannot read event server configuration",
      });
      const error = page
        .getByRole("alert")
        .filter({ hasText: "Cannot read event server configuration" });
      await error.waitFor();
      expect(await hint.count()).toBe(0);
      const reads = await gateway.deferNext("config.get");
      await refresh.click();
      await gateway.waitForRequest("config.get", { after: reads });
      await gateway.resolveDeferred("config.get", configSnapshot(config, "mcp-config"));
      await error.waitFor({ state: "hidden" });
      await page.locator("#cron-event-server").click();
      await page.getByRole("option", { name: "deployments", exact: true }).click();
      await page
        .getByText("This server advertises no supported events.", { exact: true })
        .waitFor();
      expect(await hint.count()).toBe(0);
      expect(await gateway.getRequests("cron.add")).toHaveLength(0);
    });
  });
});
