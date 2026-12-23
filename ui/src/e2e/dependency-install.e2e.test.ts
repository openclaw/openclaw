import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  pluginMethodResponses,
  pluginMethods,
  calendarPlugin,
} from "../pages/plugins/plugins.e2e.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Dependency install" });
const sessionKey = "agent:main:main";
const packageName = "@example/workspace-assistant";
const id = "ch_" + Buffer.from(packageName).toString("base64url");
const digest = "a".repeat(64);
function detail(installed = false, blocked = false) {
  return {
    plugin: {
      id,
      catalog: {
        name: "Workspace Assistant",
        author: "example",
        official: true,
        latestVersion: "1.2.0",
      },
      local: {
        installed,
        enabled: installed,
        action: installed ? "manage" : "install",
        ...(installed ? { pluginId: "workspace-assistant" } : {}),
      },
    },
    detail: {
      origin: "clawhub",
      packageName,
      selectedRelease: { version: "1.2.0" },
      skills: [{ name: "gog" }],
      dependencyPlan: {
        root: {
          id: "workspace-assistant",
          ref: packageName,
          version: "1.2.0",
          installed,
          enabled: installed,
        },
        plugins: [
          {
            id: "storage",
            ref: "@example/storage",
            version: "1.0.0",
            name: "Storage",
            installed: false,
            enabled: false,
            skills: [],
            path: ["workspace-assistant", "storage"],
          },
        ],
        blockers: blocked
          ? [
              {
                path: ["workspace-assistant", "storage"],
                message:
                  "Storage 2.0.0 is installed, but this plugin requires 1.0.0. Review it in Settings.",
              },
            ]
          : [],
      },
    },
  };
}
async function setup(page: Page, blocked = false) {
  return installMockGateway(page, {
    sessionKey,
    assistantName: "Helper",
    featureMethods: [...pluginMethods, "plugins.skills.read", "skills.install"],
    historyMessages: [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "This plugin needs Storage and gogcli. Review them together before installing.",
          },
          {
            type: "clawhub",
            kind: "plugin",
            id,
            name: "Workspace Assistant",
            official: true,
            installed: false,
          },
        ],
        timestamp: 1_780_000_000_000,
      },
    ],
    methodResponses: {
      ...pluginMethodResponses(),
      "plugins.catalog.get": detail(false, blocked),
      "plugins.skills.read": {
        name: "gog",
        rootPath: "skills/gog",
        entryPath: "SKILL.md",
        inventoryComplete: true,
        files: [],
        directories: [],
        version: "1.2.0",
        dependencies: {
          digest,
          binaries: [{ name: "gog", installed: false }],
          installers: [
            {
              id: "brew",
              kind: "brew",
              label: "Install gog (brew)",
              specifier: "gogcli",
              recipeDigest: digest,
              bins: ["gog"],
              ready: true,
            },
          ],
        },
      },
      "skills.install": { ok: true, message: "Installed gogcli", code: 0, stdout: "", stderr: "" },
    },
  });
}
async function capture(
  page: Page,
  name: string,
  target = page.locator(".dependency-install-card").first(),
) {
  const surface = page.locator(".chat-thread").first();
  const frame = await takeControlUiScreenshotFrame(page, surface, [target], {
    animations: "disabled",
    elements: [surface, target],
    scrollTo: target,
  });
  await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
  await writeFile(path.join(suite.artifactDir, name + "-thread.png"), frame.elements[0]!.png);
  await writeFile(
    path.join(suite.artifactDir, name + "-bounds.json"),
    JSON.stringify(frame.elements.map((element) => element.bounds)),
  );
}

suite.define(() => {
  it("installs reviewed plugin and CLI dependencies in order and retries only unfinished work", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "dark" },
      async ({ page }) => {
        const gateway = await setup(page);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const card = page.getByRole("region", {
          name: "Install Workspace Assistant?",
          exact: true,
        });
        await card.getByText("gogcli", { exact: true }).waitFor();
        expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
        expect(await gateway.getRequests("skills.install")).toHaveLength(0);
        await capture(page, "ready");
        await gateway.deferNext("plugins.install");
        await gateway.deferNext("skills.install");
        await card.getByRole("button", { name: "Install 3 items", exact: true }).click();
        const storage = await gateway.waitForRequest("plugins.install");
        expect(storage.params).toEqual({
          source: "clawhub",
          packageName: "@example/storage",
          version: "1.0.0",
          expectedPluginId: "storage",
          sessionKey,
          agentId: "main",
        });
        await capture(page, "installing");
        await gateway.resolveDeferred("plugins.install", {
          ok: true,
          plugin: {
            ...calendarPlugin,
            id: "storage",
            name: "Storage",
            packageName: "@example/storage",
          },
          restartRequired: false,
        });
        await gateway.waitForRequest("skills.install");
        await gateway.rejectDeferred("skills.install", {
          code: "UNAVAILABLE",
          message: "Couldn’t install gogcli. Check Homebrew and retry.",
        });
        await card
          .getByRole("alert")
          .getByText(/Couldn’t install gogcli/)
          .waitFor();
        expect(await gateway.getRequests("plugins.install")).toHaveLength(1);
        await capture(page, "failed");
        await gateway.deferNext("plugins.install", { packageName });
        await card.getByRole("button", { name: "Retry", exact: true }).click();
        await expect
          .poll(async () => (await gateway.getRequests("plugins.install")).length)
          .toBe(2);
        const installs = await gateway.getRequests("plugins.install");
        expect(installs[1]!.params).toMatchObject({
          source: "clawhub",
          packageName,
          version: "1.2.0",
          sessionKey,
          agentId: "main",
        });
        expect(await gateway.getRequests("skills.install")).toHaveLength(2);
        await gateway.setMethodResponse("plugins.catalog.get", detail(true));
        await gateway.resolveDeferred("plugins.install", {
          ok: true,
          plugin: {
            ...calendarPlugin,
            id: "workspace-assistant",
            name: "Workspace Assistant",
            packageName,
          },
          restartRequired: false,
        });
        await page.locator(".chat-clawhub-card").getByText("Installed", { exact: true }).waitFor();
        expect(await gateway.getRequests("mcp.authLogin")).toHaveLength(0);
      },
    ));

  it("blocks incompatible dependency versions before any install request", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "dark" },
      async ({ page }) => {
        const gateway = await setup(page, true);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const card = page.getByRole("region", {
          name: "Install Workspace Assistant?",
          exact: true,
        });
        await card.getByText(/Storage 2.0.0 is installed/).waitFor();
        expect(await card.getByRole("button", { name: /^Install / }).isDisabled()).toBe(true);
        expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
        expect(await gateway.getRequests("skills.install")).toHaveLength(0);
        await capture(page, "conflict");
      },
    ));

  it.skipIf(!process.env.OPENCLAW_DEPENDENCY_PROOF_STAGE)(
    "captures dependency install review on the named source revision",
    () =>
      suite.withPage(
        { viewport: { width: 1280, height: 900 }, colorScheme: "dark" },
        async ({ page }) => {
          await setup(page);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          const before = process.env.OPENCLAW_DEPENDENCY_PROOF_STAGE === "before";
          const target = page
            .locator(before ? ".chat-clawhub-card" : ".dependency-install-card")
            .first();
          await target.getByText(before ? "Ready to install" : "gogcli", { exact: true }).waitFor();
          await capture(page, before ? "before" : "after", target);
          if (!before) {
            for (const width of [400, 820]) {
              await page.setViewportSize({ width, height: 900 });
              await capture(page, "after-" + width, target);
              expect(
                await target.evaluate((element) => element.scrollWidth <= element.clientWidth),
              ).toBe(true);
            }
          }
        },
      ),
  );
});
