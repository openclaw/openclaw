import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Projects mocked Gateway E2E",
  startServerBeforeBrowser: true,
});

const config = {
  gateway: {
    roles: {
      default: "contractor",
      definitions: {
        admin: { sessions: { others: "write" }, agents: "*", scopes: ["operator.admin"] },
        contractor: {
          sessions: { others: "none" },
          agents: ["main"],
          scopes: ["operator.sessions.write"],
          projects: ["site"],
        },
        operator: { sessions: { others: "write" }, agents: "*", scopes: ["operator.write"] },
        viewer: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
      },
    },
  },
};
const projects = [
  {
    id: "workspace:main",
    displayName: "main",
    source: "workspace",
    agentId: "main",
    repoRoot: "/home/openclaw/.openclaw/workspace",
  },
  {
    id: "site",
    displayName: "site",
    source: "registered",
    repositoryIdentity: "openclaw/site",
    repoRoot: "/srv/projects/site",
    originUrl: "https://github.com/openclaw/site.git",
  },
  {
    id: "docs",
    displayName: "docs",
    source: "cloned",
    repositoryIdentity: "openclaw/docs",
    repoRoot: "/home/openclaw/.openclaw/projects/docs",
    originUrl: "https://github.com/openclaw/docs.git",
  },
];

const api = { id: "api", displayName: "api", source: "registered", repoRoot: "/srv/projects/api" };
const listing = {
  path: "/srv/projects",
  home: "/home/openclaw",
  parent: "/srv",
  entries: [
    { name: "api", path: api.repoRoot },
    { name: "site", path: "/srv/projects/site" },
  ],
};

function installProjectsGateway(page: Page) {
  return installMockGateway(page, {
    featureMethods: [
      ...defaultControlUiFeatureMethods,
      "projects.list",
      "projects.register",
      "projects.remove",
      "projects.rename",
      "projects.add",
    ],
    methodResponses: {
      "projects.list": { projects },
      "config.get": {
        raw: JSON.stringify(config),
        config,
        hash: "projects-config-0",
        valid: true,
      },
      "config.patch": { ok: true },
      "fs.listDir": listing,
      "projects.register": api,
    },
  });
}

async function capture(page: Page, name: string) {
  // Let dialog and menu transitions finish so the proof shows settled surfaces.
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished)),
  );
  await page.screenshot({ path: path.join(suite.artifactDir, name) });
}

suite.define(() => {
  it.each(["accepted", "rejected"] as const)(
    "keeps the folder picker open when a rename is %s",
    (outcome) =>
      suite.withPage(
        { viewport: { width: 1100, height: 760 }, colorScheme: "light", reducedMotion: "reduce" },
        async ({ page }) => {
          const renamed = { ...projects[1], displayName: "Website" };
          const gateway = await installProjectsGateway(page);
          await page.goto(suite.server.baseUrl + "projects");
          await page.getByRole("row", { name: /openclaw\/site/ }).click();
          const details = page.locator(".projects-detail");
          await details.getByRole("button", { name: "Rename" }).click();
          const rename = page.locator(".input-dialog");
          await rename.getByRole("textbox").fill(renamed.displayName);
          await gateway.deferNext("projects.rename");
          await rename.getByRole("button", { name: "Rename" }).click();
          expect((await gateway.waitForRequest("projects.rename")).params).toEqual({
            projectId: "site",
            name: "Website",
          });
          const saving = details.getByRole("button", { name: /Saving/ });
          await saving.press("Enter");
          expect(await gateway.getRequests("projects.rename")).toHaveLength(1);
          expect(await page.locator(".input-dialog").count()).toBe(0);
          await details.getByRole("button", { name: "Close" }).click();
          const trigger = page.getByRole("button", { name: "Register project" });
          expect(await trigger.isEnabled()).toBe(true);
          await trigger.click();
          expect(await page.getByRole("menuitem", { name: "Clone from GitHub" }).isDisabled()).toBe(
            true,
          );
          await page.getByRole("menuitem", { name: "Browse folders on this computer" }).click();
          const picker = page.locator(".projects-browse");
          const folder = picker.getByRole("combobox");
          await picker.getByRole("option", { name: "api" }).waitFor();
          await gateway.setMethodResponse("fs.listDir", {
            ...listing,
            path: api.repoRoot,
            parent: listing.path,
            entries: [{ name: "src", path: api.repoRoot + "/src" }],
          });
          await picker.getByRole("option", { name: "api" }).click();
          await picker.getByRole("option", { name: "src" }).waitFor();
          expect(
            (await gateway.waitForRequest("fs.listDir", { match: { path: api.repoRoot } })).params,
          ).toEqual({ path: api.repoRoot });
          const use = picker.getByRole("button", { name: "Use this folder" });
          expect(await use.isDisabled()).toBe(true);
          await use.click({ force: true });
          expect(await gateway.getRequests("projects.register")).toHaveLength(0);
          expect(await gateway.getRequests("projects.add")).toHaveLength(0);
          await folder.click();
          if (outcome === "accepted") {
            await gateway.setMethodResponse("projects.list", {
              projects: [projects[0], renamed, projects[2]],
            });
            await gateway.resolveDeferred("projects.rename", renamed);
          } else {
            await gateway.rejectDeferred("projects.rename", { message: "Rename was declined" });
          }
          await expect.poll(() => use.isEnabled()).toBe(true);
          expect(await folder.evaluate((input) => document.activeElement === input)).toBe(true);
          expect(await folder.inputValue()).toBe(api.repoRoot);
          expect(await picker.getByRole("option", { name: "src" }).isVisible()).toBe(true);
          if (outcome === "rejected") {
            expect(
              await page
                .locator("[role=alert]")
                .filter({ hasText: "site: Rename was declined" })
                .count(),
            ).toBe(1);
          }
          await gateway.setMethodResponse("projects.list", {
            projects: [
              ...(outcome === "accepted" ? [projects[0], renamed, projects[2]] : projects),
              api,
            ],
          });
          await use.click();
          expect((await gateway.waitForRequest("projects.register")).params).toEqual({
            path: api.repoRoot,
          });
          await details.getByRole("heading", { name: "api", exact: true }).waitFor();
          expect(await gateway.getRequests("projects.rename")).toHaveLength(1);
          expect(await gateway.getRequests("projects.register")).toHaveLength(1);
        },
      ),
  );

  it("lists projects, shares one with a role, and explains locked roles", () =>
    suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const gateway = await installProjectsGateway(page);
      await page.goto(`${suite.server.baseUrl}projects`);
      await page.getByRole("heading", { name: "Projects", level: 1 }).waitFor();
      const tabs = page.getByRole("tablist", { name: "Session sections" }).getByRole("tab");
      expect(await tabs.allTextContents()).toEqual(["Sessions", "Projects", "Worktrees"]);
      // The hub header names the page; the table section adds no second heading.
      expect(await page.locator(".settings-section__heading").count()).toBe(0);
      const site = page.locator("tbody tr", { hasText: "openclaw/site" });
      await expect.poll(() => site.textContent()).toContain("contractor");
      await capture(page, "projects-table.png");

      await page.getByRole("button", { name: "Register project" }).click();
      await page.getByRole("menuitem", { name: "Browse folders on this computer" }).waitFor();
      await capture(page, "projects-register-menu.png");
      await page.getByRole("menuitem", { name: "Browse folders on this computer" }).click();
      const browser = page.locator(".projects-browse");
      await browser.getByRole("option", { name: "api" }).waitFor();
      await capture(page, "projects-browse.png");
      await browser.getByRole("button", { name: "Use this folder" }).click();
      await expect
        .poll(async () =>
          (await gateway.getRequests("projects.register")).map(({ params }) => params),
        )
        .toEqual([{ path: "/srv/projects" }]);
      await browser.waitFor({ state: "detached" });

      await page.getByRole("row", { name: /^docs openclaw\/docs/ }).press("Enter");
      const dialog = page.locator(".projects-detail");
      await dialog.waitFor();
      const contractor = dialog.getByRole("switch", { name: "contractor" });
      expect(await contractor.isChecked()).toBe(false);
      expect(await dialog.getByRole("switch", { name: "operator" }).isDisabled()).toBe(true);
      expect(await dialog.getByRole("switch", { name: "viewer" }).isDisabled()).toBe(true);
      await capture(page, "projects-details.png");
      await page.setViewportSize({ width: 390, height: 844 });
      await capture(page, "projects-details-phone.png");
      await page.setViewportSize({ width: 1280, height: 900 });
      await contractor.click();
      await expect
        .poll(async () => (await gateway.getRequests("config.patch")).map(({ params }) => params))
        .toEqual([
          expect.objectContaining({
            raw: expect.stringContaining('"projects":["site","docs"]'),
          }),
        ]);
    }));
});
