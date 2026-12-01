import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { assertServedUi, pairFixture } from "./chat-lifecycle.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

let instance: OpenClawTestInstance;
const captureProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const suite = createControlUiE2eSuite({
  name: "Projects first read through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const gateway = await createOpenClawTestInstance({
      name: "projects-first-read",
      config: {
        gateway: { controlUi: { enabled: true, communityInvite: false } },
        cron: { enabled: false },
        plugins: { enabled: false },
      },
    });
    instance = gateway;
    try {
      await gateway.startGateway();
      return {
        baseUrl: `http://127.0.0.1:${gateway.port}/`,
        close: () => gateway.cleanup(),
      };
    } catch (error) {
      return runQaGatewayFixture(
        async () => {
          throw error;
        },
        () => gateway.cleanup(),
      );
    }
  },
});

suite.define(() => {
  it(
    "does not report an unread project list as empty and fills it after reconnect",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(
            {
              ...createControlUiE2eContextOptions(),
              serviceWorkers: "allow",
              viewport: { width: 1280, height: 900 },
            },
            async ({ page }) => {
              await pairFixture(page, instance);
              await page.goto(new URL("projects", suite.server.baseUrl).href);
              await assertServedUi(page, suite.server.baseUrl);
              const projects = page.locator("openclaw-projects-page");
              const workspace = projects.getByRole("row", { name: /Agent workspace/ });
              await workspace.waitFor();
              // Load the route module first so the subsequent interruption only blocks list data.
              await page.getByRole("tab", { name: "Sessions", exact: true }).click();
              await projects.waitFor({ state: "detached" });

              await instance.stopGateway();
              await waitForControlUiGatewayReconnecting(page);
              await page.getByRole("tab", { name: "Projects", exact: true }).click();
              await projects.waitFor();
              const offlineProjectText = (await projects.textContent()) ?? "";
              if (captureProof) {
                await writeFile(
                  path.join(suite.artifactDir, "01-projects-first-read-offline.png"),
                  await takeControlUiViewportScreenshot(page, projects, [
                    projects.getByRole("searchbox", { name: "Search projects" }),
                  ]),
                );
              }
              expect(offlineProjectText).not.toContain("No projects yet.");
              await projects.getByText("Projects will load when the Gateway reconnects.").waitFor();
              expect(await workspace.isVisible()).toBe(false);

              await instance.startGateway();
              await waitForControlUiGatewayReady(page);
              await workspace.waitFor();
              expect(
                await projects
                  .getByText("Projects will load when the Gateway reconnects.")
                  .isVisible(),
              ).toBe(false);
              if (captureProof) {
                await writeFile(
                  path.join(suite.artifactDir, "02-projects-recovered.png"),
                  await takeControlUiViewportScreenshot(page, projects, [workspace]),
                );
              }
              const search = projects.getByRole("searchbox", { name: "Search projects" });
              await search.fill("no-matching-synthetic-project");
              await projects.getByText("No projects match your search.").waitFor();
              await search.fill("");
              await workspace.waitFor();
            },
          ),
      }),
    60_000,
  );
});
