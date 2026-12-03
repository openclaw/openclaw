import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { waitForControlUiDocument } from "../../../src/commands/control-ui-handoff.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  loginOrigin,
  loginProvider,
  startProviderBrowserLoginFixture,
} from "./provider-browser-login.test-support.ts";

let fixture: Awaited<ReturnType<typeof startProviderBrowserLoginFixture>>;
const browserArgs: string[] = [];
const suite = createControlUiE2eSuite({
  name: "Model setup keeps its agent through real provider authorization",
  startServerBeforeBrowser: true,
  browserLaunchOptions: { args: browserArgs },
  async startServer() {
    fixture = await startProviderBrowserLoginFixture({
      agents: {
        entries: {
          main: { identity: { name: "Atlas" } },
          research: { identity: { name: "Research" } },
        },
      },
    });
    try {
      const document = await waitForControlUiDocument({
        url: `http://127.0.0.1:${fixture.instance.port}/`,
        timeoutMs: 90_000,
      });
      expect(document.ready, JSON.stringify(document)).toBe(true);
    } catch (error) {
      await fixture.close();
      throw error;
    }
    browserArgs.push(
      `--host-resolver-rules=MAP files.proxy.test:443 127.0.0.1:${fixture.edgePort}`,
      "--no-proxy-server",
    );
    return {
      baseUrl: fixture.baseUrl,
      close: () =>
        runQaGatewayFixture(
          () => fs.writeFile(path.join(suite.artifactDir, "gateway.log"), fixture.instance.logs()),
          () => fixture.close(),
        ),
    };
  },
});

suite.define(() => {
  it("carries Chat and New Session to the provider consumer while preserving Settings and overrides", async () => {
    await suite.withPage(
      {
        ignoreHTTPSErrors: true,
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1280, height: 900 },
      },
      async ({ page, context }) => {
        await page.goto(`${loginOrigin}/settings/model-providers`);
        await page
          .getByLabel("Gateway secret", { exact: true })
          .fill(fixture.instance.gatewayToken);
        await page.locator(".login-gate__connect").click();
        await page.locator('[data-kind="pairing-required"]').waitFor();
        const devices = await fixture.instance.cli(["devices", "list", "--json"]);
        expect(devices.code, devices.stderr).toBe(0);
        const pending = JSON.parse(devices.stdout).pending;
        expect(pending).toHaveLength(1);
        const approved = await fixture.instance.cli(["devices", "approve", pending[0].requestId]);
        expect(approved.code, approved.stderr).toBe(0);
        await waitForControlUiGatewayReady(page);
        const selectedAgent = page.locator(
          ".settings-sidebar openclaw-agent-select .agent-select__trigger",
        );
        await selectedAgent.filter({ hasText: "Atlas" }).waitFor();

        const cases = [
          { entry: "chat", url: "/chat/research", expected: "research" },
          { entry: "new", url: "/new?agent=research", expected: "research" },
          { entry: "override", url: "/new?agent=research", expected: "main" },
          { entry: "direct", url: "/settings/model-providers", expected: "main" },
          { entry: "first-run", url: "/settings/model-setup?firstRun=1", expected: "research" },
        ];
        for (const scenario of cases) {
          const previousRequests = fixture.loginAgents.length;
          if (scenario.entry === "first-run") {
            // Beta keeps first-run setup separate from Models and uses the Chat agent.
            await page.goto(loginOrigin + "/chat/research");
            await waitForControlUiGatewayReady(page);
            await page.locator("[data-chat-model-setup]").first().waitFor();
          }
          await page.goto(loginOrigin + scenario.url);
          await waitForControlUiGatewayReady(page);
          if (["chat", "new", "override"].includes(scenario.entry)) {
            const setup =
              scenario.entry === "chat"
                ? page.locator("[data-chat-model-setup]").first()
                : page.getByRole("button", { name: "Set up a model", exact: true }).first();
            await setup.click();
            await page.waitForURL((url) => url.pathname.endsWith("/settings/model-providers"));
            expect(new URL(page.url()).searchParams.get("provider")).toBeNull();
            if (scenario.entry === "override") {
              await page
                .locator(".settings-sidebar openclaw-agent-select .agent-select__trigger")
                .click();
              await page
                .locator(".settings-sidebar [data-agent-option]")
                .filter({ hasText: "Atlas" })
                .click();
              await selectedAgent.filter({ hasText: "Atlas" }).waitFor();
            }
          }
          if (scenario.entry === "first-run") {
            await page.locator(".model-setup [data-models-connect]").click();
            await page.locator("[data-models-login-search]").fill(loginProvider);
            await page.locator(`[data-models-login-provider="${loginProvider}"]`).click();
            await page.getByRole("button", { name: "Fixture browser sign-in" }).click();
          } else {
            await page.locator("[data-models-catalog-search]").fill(loginProvider);
            await page.locator(`[data-models-catalog-provider="${loginProvider}"] button`).click();
          }
          const link = page.locator(".wizard-step__external-link");
          await link.waitFor();
          const popup = context.waitForEvent("page");
          await link.click();
          const providerPage = await popup;
          await providerPage.getByRole("heading", { name: "Authorize fixture account" }).waitFor();
          expect(new Set(fixture.loginAgents.slice(previousRequests)), scenario.entry).toEqual(
            new Set([scenario.expected]),
          );
          if (["chat", "new"].includes(scenario.entry)) {
            expect(await selectedAgent.filter({ hasText: "Research" }).isVisible()).toBe(true);
          }
          await page
            .locator("openclaw-modal-dialog")
            .getByRole("button", { name: "Cancel sign-in", exact: true })
            .click();
          await expect.poll(() => page.locator("openclaw-modal-dialog").count()).toBe(0);
          await providerPage.close();
          expect(fixture.requests).not.toContain("/token");
          console.info("Real provider authorization target", scenario.entry, scenario.expected);
        }
        await fs.writeFile(
          path.join(suite.artifactDir, "targets.json"),
          JSON.stringify(fixture.loginAgents),
        );
      },
    );
  }, 120_000);
});
