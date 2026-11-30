import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eSuite } from "../../e2e/control-ui-e2e-suite.test-support.ts";
import { takeControlUiScreenshotFrame } from "../../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, reconnectMockGateway } from "../../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../../test-helpers/control-ui-layout-shift.ts";

const suite = createControlUiE2eSuite({ name: "Registry skill page" });
const row = {
  score: 1,
  slug: "field-notes",
  installRef: "@trail/field-notes",
  registry: "https://clawhub.ai",
  displayName: "Field Notes",
  ownerHandle: "trail",
  summary: "Turn field observations into a dated notebook with locations and references.",
  version: "2.4.1",
  updatedAt: Date.UTC(2026, 10, 12),
  icon: "https://clawhub.ai/icons/field-notes.png",
};
const sibling = {
  ...row,
  installRef: "@forest/field-notes",
  displayName: "Forest Journal",
  ownerHandle: "forest",
  summary: "Organize forest surveys by site and season.",
};
async function setup(page: Page) {
  const gateway = await installMockGateway(page, {
    featureMethods: [
      "skills.status",
      "skills.library.list",
      "skills.categories",
      "skills.search",
      "skills.detail",
      "skills.install",
    ],
    operatorScopes: ["operator.admin", "operator.read", "operator.write"],
    heldMethods: ["skills.detail"],
    methodResponses: {
      "skills.search": { results: [row, sibling] },
      "skills.categories": { categories: [] },
    },
  });
  await page.route("**/__openclaw__/catalog-icon/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="13" fill="#38786a"/><path d="M18 13h28v40H18z" fill="#fff7df"/><path d="M23 13v40m4-29h13m-13 8h10" fill="none" stroke="#38786a" stroke-width="3"/></svg>',
    }),
  );

  return gateway;
}
suite.define(() => {
  it.each([400, 820, 1280])(
    "opens the exact registry result while detail is pending at %ipx",
    async (width) => {
      await suite.withPage({ viewport: { width, height: 800 } }, async ({ page }) => {
        const gateway = await setup(page);
        await page.goto(new URL("skills", suite.server.baseUrl).href);
        const card = page.locator('[data-skill-id="remote:@trail/field-notes"]');
        await card.getByText(row.summary).waitFor();
        await card.locator("img").waitFor();
        expect(await card.getByRole("button", { name: "Add Field Notes" }).isEnabled()).toBe(true);
        await card.getByRole("button", { name: "Open Field Notes details" }).click();
        await gateway.waitForRequest("skills.detail", { match: { slug: row.installRef } });
        const region = page.locator(".skills-detail-surface");
        const hero = region.locator(".plugin-catalog-detail__hero");
        await region.locator(".plugins-settings-breadcrumb__current").waitFor();
        const title = region.getByRole("heading", { name: row.displayName });
        await title.waitFor();
        const node = await title.elementHandle();
        const add = region.getByRole("button", { name: "Add Field Notes" });
        expect(await add.isEnabled()).toBe(true);
        expect(await region.locator(".skill-page__publisher summary").textContent()).toContain(
          "@trail",
        );
        await region.getByText(row.summary).waitFor();
        await region.getByText(row.version).waitFor();
        await region.getByText("Nov 12, 2026").waitFor();
        expect(await region.locator(".skill-tile img").getAttribute("src")).toMatch(/^blob:/u);
        expect(await region.locator(".plugin-catalog-detail__hero .skeleton").count()).toBe(0);
        const facts = region.locator(".skill-page__facts");
        const bounds = await add.boundingBox();
        const factsTop = (await facts.boundingBox())?.y;
        const summary = region.getByText(row.summary);
        const summaryTop = (await summary.boundingBox())?.y;
        if (width === 1280 && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const frame = await takeControlUiScreenshotFrame(page, region, [hero], {
            elements: [hero],
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, "after-clean.png"), frame.png);
          await writeFile(
            path.join(suite.artifactDir, "bounds.json"),
            JSON.stringify(frame.elements[0]!.bounds),
          );
        }
        const shifts = await observeLayoutShifts(page);
        await gateway.resolveDeferred("skills.detail", {
          skill: {
            slug: row.slug,
            displayName: row.displayName,
            summary: row.summary,
            icon: row.icon,
            updatedAt: row.updatedAt,
            createdAt: row.updatedAt,
          },
          card: {
            status: "available",
            content:
              "# Collect observations\n\nRecord a location before starting your field notes.",
          },
          ...(width === 400
            ? { downloadability: { status: "unavailable", reason: "Withdrawn by the publisher." } }
            : {}),
          owner: { handle: "trail" },
          latestVersion: { version: "2.5.0", createdAt: row.updatedAt },
        });
        await region.getByRole("heading", { name: "Collect observations" }).waitFor();
        await region.getByText("2.5.0").waitFor();
        expect(await title.evaluate((el, prev) => el === prev, node)).toBe(true);
        expect(await add.boundingBox()).toEqual(bounds);
        expect((await facts.boundingBox())?.y).toBe(factsTop);
        expect((await summary.boundingBox())?.y).toBe(summaryTop);
        if (width === 400) {
          expect(await add.isDisabled()).toBe(true);
          await region.getByRole("alert").getByText("Withdrawn by the publisher.").waitFor();
        }
        expect(await shifts.evaluate((s) => s.read().value)).toBe(0);
        await shifts.evaluate((s) => s.stop());

        await region.getByRole("link", { name: "Skills" }).click();
        await page.getByRole("searchbox").fill("forest");
        await gateway.waitForRequest("skills.search", { match: { query: "forest" } });
        await gateway.deferNext("skills.detail");
        await page.getByRole("button", { name: "Open Forest Journal details" }).click();
        await gateway.waitForRequest("skills.detail", { match: { slug: sibling.installRef } });
        await region.getByRole("heading", { name: sibling.displayName }).waitFor();
        expect(await region.getByText(row.summary).count()).toBe(0);
        await gateway.rejectDeferred("skills.detail", {
          code: "UNAVAILABLE",
          message: "Registry is unavailable",
        });
        await region.getByRole("alert").getByText("Registry is unavailable").waitFor();
        expect(await region.getByRole("button", { name: /Add/u }).count()).toBe(0);
      });
    },
  );
  it("drops the preview on reconnect and respects an unavailable release", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      const gateway = await setup(page);
      await page.goto(new URL("skills", suite.server.baseUrl).href);
      await page.getByRole("button", { name: "Open Field Notes details" }).click();
      await gateway.waitForRequest("skills.detail", { match: { slug: row.installRef } });
      const region = page.locator(".skills-detail-surface");
      await region.getByRole("heading", { name: row.displayName }).waitFor();
      await reconnectMockGateway(page, gateway, "second-registry");
      await gateway.waitForRequest("skills.detail", { after: 1, match: { slug: row.installRef } });
      await region.locator(".plugin-catalog-detail--loading").waitFor();
      expect(await region.getByRole("heading").count()).toBe(0);
      await gateway.resolveDeferred("skills.detail", {
        skill: {
          slug: row.slug,
          displayName: row.displayName,
          summary: row.summary,
          createdAt: row.updatedAt,
          updatedAt: row.updatedAt,
        },
        downloadability: { status: "unavailable", reason: "This release has been withdrawn." },
      });
      const reason = region.getByRole("alert").getByText("This release has been withdrawn.");
      await reason.waitFor();
      expect(await region.getByRole("button", { name: "Add Field Notes" }).isDisabled()).toBe(true);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const frame = await takeControlUiScreenshotFrame(page, region, [reason], {
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, "unavailable.png"), frame.png);
      }
    });
  });
  it("keeps a cold URL honest even when its background browse knows the same row", async () => {
    await suite.withPage({}, async ({ page }) => {
      const gateway = await setup(page);
      await page.goto(new URL("skills/clawhub/" + row.installRef, suite.server.baseUrl).href);
      await gateway.waitForRequest("skills.detail", { match: { slug: row.installRef } });
      const region = page.locator(".skills-detail-surface");
      await region.locator(".plugin-catalog-detail--loading").waitFor();
      expect(await region.getByRole("heading").count()).toBe(0);
      expect(await region.getByRole("button").count()).toBe(0);
      await gateway.resolveDeferred("skills.detail", { skill: null });
      await region.getByText("Skill not found.").waitFor();
      expect(await region.getByRole("button").count()).toBe(0);
    });
  });
});
