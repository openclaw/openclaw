import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "OpenClaw ID join requests" });
const evidence = process.env.OCID_JOIN_REQUEST_EVIDENCE;

async function openControlUi(page: Page, loadAccessPlugin = false) {
  const now = Math.floor(Date.now() / 1000);
  const scenario = {
    sessionKey: "agent:main:join-request-proof",
    openclawIdEnabled: true,
    featureMethods: [...defaultControlUiFeatureMethods, "openclawId.status", "openclawId.people"],
    methodResponses: {
      "openclawId.people": {
        link: {
          linked: true,
          invites: [
            {
              inviteId: "ada",
              label: "ada@example.test",
              status: "pending",
              pending: {
                devicePub: "ed25519:" + "b".repeat(64),
                requestedAt: now - 120,
                decideBy: now + 3 * 86_400,
                reported: { email: "ada@example.test", displayName: "Ada Lovelace" },
              },
            },
          ],
        },
      },
      "openclawId.status": {
        status: { state: "on", tunnel: { state: "running", relayOnline: true } },
        channel: "local_operator",
        owner: true,
        link: { linked: true, hostname: "studio-e61zr.crabd.xyz" },
        services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
      },
    },
  };
  const gateway = loadAccessPlugin
    ? await installNativePluginMockGateway(page, {
        ...scenario,
        nativePlugins: [
          {
            pluginId: "openclaw-id-access",
            rootDir: path.resolve("extensions/openclaw-id-access"),
            source: "./browser/index.tsx",
          },
        ],
      })
    : await installMockGateway(page, scenario);

  await page.goto(new URL("new", suite.server.baseUrl).href);
  await page.waitForFunction(() => window.openclawControlUi?.snapshot().ready);
  await gateway.waitForRequest("openclawId.status");
}

async function capture(page: Page, name: string) {
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${evidence}/${name}.png`, animations: "disabled" });
  }
}

suite.define(() => {
  it("prompts an owner about a join request and lists it in the Inbox", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await openControlUi(page);
      const prompt = page.locator("openclaw-modal-dialog .exec-approval-card");
      await expect
        .poll(() => prompt.locator(".exec-approval-title").textContent())
        .toBe("Ada Lovelace asked to join");
      expect(await prompt.locator(".exec-approval-sub").first().textContent()).toBe(
        "3d left to decide",
      );
      await capture(page, "prompt");
      await prompt.getByRole("button", { name: "Later" }).click();
      await expect.poll(() => prompt.count()).toBe(0);

      await page.locator("openclaw-sidebar-attention:visible .sidebar-issues-button").click();
      const row = page.locator('[data-attention-kind="openClawIdRequest"]');
      await expect.poll(() => row.textContent()).toContain("Ada Lovelace asked to join");
      expect(await row.textContent()).toContain("3d left to decide");
      await capture(page, "inbox");
      const requestUrl = new URL(
        "plugin?plugin=openclaw-id-access&id=access&p.request=member%3Aada",
        suite.server.baseUrl,
      ).href;
      await row.locator("a").click();
      await expect.poll(() => page.url()).toBe(requestUrl);

      await page.reload();
      await page.waitForFunction(() => window.openclawControlUi?.snapshot().ready);
      expect(page.url()).toBe(requestUrl);
      await page.locator("openclaw-sidebar-attention:visible .sidebar-issues-button").click();
      await expect.poll(() => row.count()).toBe(1);
      // Later holds across reloads until another request arrives.
      expect(await prompt.count()).toBe(0);
    });
  });

  it("keeps the device ID label on one line in a mobile Inbox request", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        await openControlUi(page, true);
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
        await page
          .getByRole("dialog", { name: "Navigation" })
          .locator(".sidebar-issues-button")
          .click();
        await page.locator('[data-attention-kind="openClawIdRequest"] a').click();

        const details = page.locator(".ocid-access__request-details[open]");
        await expect.poll(() => details.locator("code").textContent()).toMatch(/^fp:[a-f0-9]{64}$/);
        const labelLines = await details
          .locator("p")
          .first()
          .evaluate(async (row) => {
            await document.fonts.ready;
            // Measure the label, not the line breaks in the intentionally wrapped fingerprint.
            const label = row.firstChild!;
            const range = document.createRange();
            range.selectNodeContents(label);
            return new Set(
              [...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => rect.top),
            ).size;
          });
        expect(labelLines).toBe(1);
      },
    );
  });
});
