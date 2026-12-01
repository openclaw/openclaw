import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { assertServedUi } from "./chat-lifecycle.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Skill Workshop inventory diagnostic",
  startServerBeforeBrowser: true,
  async startServer() {
    instance = await createOpenClawTestInstance({
      name: "skill-workshop-inventory",
      entrypoint: ["dist/index.js"],
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
      config: {
        gateway: { bind: "loopback", controlUi: { enabled: true } },
        agents: { defaults: { model: { primary: "fixture/catalog-only" } }, entries: { main: {} } },
        models: { catalogRefresh: { enabled: false } },
        discovery: { mdns: { mode: "off" } },
        update: { checkOnStart: false },
        hooks: { enabled: false },
        plugins: {
          allow: ["skill-workshop"],
          entries: { "skill-workshop": { config: { autonomous: { mode: "off" } } } },
        },
        meta: { migrations: { skillWorkshopPlugin: true } },
      },
    });
    try {
      await instance.startGateway();
      return {
        baseUrl: "http://127.0.0.1:" + instance.port + "/",
        close: () => instance.cleanup(),
      };
    } catch (error) {
      await instance.cleanup();
      throw error;
    }
  },
});

const workshopSelector = "openclaw-skill-workshop-page";
const learned = "audit-learned-skill";
const sibling = "audit-healthy-skill";

async function seed(name: string, content: Buffer | string) {
  const directory = path.join(instance.state.agentDir(), "workshop-skills", name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "SKILL.md"), content);
}

function skill(name: string) {
  return [
    "---",
    "name: " + name,
    "description: Verify the label.",
    "---",
    "",
    "Read the checklist.",
    "",
  ].join("\n");
}

async function capture(page: Page, workshop: Locator, stage: string, visible: Locator) {
  if (!process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim()) {
    return;
  }
  const { png } = await takeControlUiScreenshotFrame(page, workshop, [visible], {
    animations: "disabled",
  });
  await writeFile(path.join(suite.artifactDir, stage + ".png"), png);
}

suite.define(() => {
  it("identifies the unreadable learned skill and can retry after its file is repaired", async () => {
    // This also represents a locally edited or restored file, not a Workshop write.
    await seed(learned, Buffer.alloc(1024 * 1024 + 1, "x"));
    await seed(sibling, skill(sibling));
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const url = new URL("plugins", suite.server.baseUrl);
      url.hash = new URLSearchParams({ token: instance.gatewayToken }).toString();
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
      );
      await page.goto(url.href);
      await waitForControlUiGatewayReady(page);
      await assertServedUi(page, suite.server.baseUrl);
      await page
        .locator("nav.sidebar-customize")
        .getByRole("link", { name: "Skill workshop", exact: true })
        .click();
      const workshop = page.locator(workshopSelector);
      const failure = workshop.getByText("Couldn’t load the Workshop. Try again.", {
        exact: false,
      });
      const retry = workshop.getByRole("button", { name: "Retry", exact: true });
      await failure.waitFor();
      const failedListText = await failure.textContent();
      expect(failedListText).toContain("file exceeds limit of 1048576 bytes");
      expect(await workshop.getByText(/^No learned skills yet/).count()).toBe(0);
      await capture(page, workshop, "inventory-error", failure);

      await seed(learned, skill(learned));
      await retry.click();
      const recovered = workshop.getByRole("button", { name: new RegExp(learned, "u") });
      await recovered.waitFor();
      await workshop.getByRole("button", { name: new RegExp(sibling, "u") }).waitFor();
      expect(await failure.count()).toBe(0);
      await capture(page, workshop, "inventory-after-retry", recovered);
      expect(failedListText).toContain(learned);
    });
  });
});
