import { writeFile } from "node:fs/promises";
import type { Page, Locator } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eSuite } from "../../e2e/control-ui-e2e-suite.test-support.ts";
import { evaluateControlUiContext } from "../../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../../test-helpers/control-ui-e2e-screenshot.ts";
import {
  createTemplateCatalogFixture,
  workflowOperator,
  soulExcerpt,
} from "./templates-catalog-gateway.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Template detail navigation" });
const fixture = createTemplateCatalogFixture(() => ({
  browser: suite.browser,
  baseUrl: suite.server.baseUrl,
}));
async function capture(page: Page, name: string, content: Locator) {
  const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [content], {
    elements: [content],
    animations: "disabled",
  });
  await writeFile(suite.artifactDir + "/" + name + ".png", frame.png);
  await writeFile(
    suite.artifactDir + "/" + name + ".json",
    JSON.stringify({
      viewport: page.viewportSize(),
      scale: await page.evaluate(() => devicePixelRatio),
      elements: frame.elements.map(({ bounds }) => ({ bounds })),
    }),
  );
}
suite.define(() => {
  const detailMethod = "templates.catalog.detail";
  const workflowRelease = {
    packageName: workflowOperator.packageName,
    version: workflowOperator.latestVersion,
  };
  it.each([400, 820, 1280])(
    "keeps the clicked release visible while its contents load at %i px",
    async (width) => {
      const entry = {
        ...workflowOperator,
        // The agent created by a Template can have a shorter name than the catalog listing.
        displayName:
          width === 400
            ? "Workflow Operator for International Travel and Field Operations"
            : workflowOperator.displayName,
        iconUrl: "/apple-touch-icon.png",
      };
      const agentDescription =
        "The created agent tracks dependencies, summarizes launch risks, and writes an operations handoff. "
          .repeat(3)
          .trim();
      const { page, gateway } = await fixture(
        { width, height: 820 },
        entry,
        width === 400 ? { agentDescription } : {},
      );
      if (width === 400) {
        const category = page.getByRole("button", { name: "Research", exact: true });
        await category.click();
        await page.locator("[data-templates-search]").fill("workflow");
        await gateway.waitForRequest("templates.catalog.search", {
          match: { category: "research", query: "workflow" },
        });
        await page.locator("[data-templates-results] [data-templates-entry]").first().waitFor();
      }
      await gateway.deferNext(detailMethod);
      const card = page.locator("[data-templates-entry]").first();
      await card.locator(".agents-home__template-card-link").click();
      await gateway.waitForRequest(detailMethod, { match: workflowRelease });
      const detail = page.locator(".plugin-catalog-detail");
      const hero = detail.locator(".plugin-catalog-detail__hero");
      const title = hero.getByRole("heading", { name: entry.displayName, exact: true });
      await title.waitFor();
      expect(await hero.locator("img[src='/apple-touch-icon.png']").count()).toBe(1);
      await hero.getByRole("link", { name: "@openclaw" }).waitFor();
      await detail.getByText(workflowOperator.summary).waitFor();
      const facts = detail.locator("dl").first();
      expect(await facts.locator("dd").allTextContents()).toEqual([
        workflowOperator.latestVersion,
        new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }).format(
          workflowOperator.updatedAtMs,
        ),
        "1.2k",
      ]);
      const add = detail.getByRole("button", { name: "Add", exact: true });
      expect(await add.isDisabled()).toBe(true);
      await detail.locator(".templates-content-skeleton").waitFor();
      await capture(page, `pending-${width}`, hero);
      const stable = () =>
        Promise.all(
          [hero, add, facts, detail.locator(".plugin-catalog-detail__summary")].map((element) =>
            element.boundingBox(),
          ),
        );
      const before = await stable();
      await gateway.resolveDeferred(detailMethod);
      await detail.getByText(soulExcerpt, { exact: true }).waitFor();
      expect(await stable()).toEqual(before);
      expect(await title.isVisible()).toBe(true);
      expect(await detail.locator(".plugin-catalog-detail__summary").textContent()).toBe(
        entry.summary,
      );
      if (width === 400) {
        await detail
          .locator(".plugin-catalog-detail__panel")
          .getByText(agentDescription, { exact: true })
          .waitFor();
      }
      expect(await add.isEnabled()).toBe(true);
      expect(await gateway.getRequests("templates.add.apply")).toHaveLength(0);
      if (width === 400) {
        await detail.getByRole("link", { name: "Templates", exact: true }).click();
        await page.locator("[data-templates-results] [data-templates-entry]").first().waitFor();
        expect(await page.locator("[data-templates-search]").inputValue()).toBe("workflow");
        expect(
          await page
            .getByRole("button", { name: "Research", exact: true })
            .getAttribute("aria-pressed"),
        ).toBe("true");
      }
    },
  );

  it("drops the clicked summary before a replacement connection can answer", async () => {
    const { page, gateway } = await fixture();
    await gateway.deferNext(detailMethod);
    await page.locator("[data-templates-entry] .agents-home__template-card-link").first().click();
    const detail = page.locator(".plugin-catalog-detail");
    await detail.getByRole("heading", { name: workflowOperator.displayName }).waitFor();
    await gateway.deferNext(detailMethod);
    await gateway.closeLatest(1012, "Restart");
    await gateway.waitForRequest(detailMethod, { match: workflowRelease, after: 1 });
    await detail.locator(".plugin-catalog-detail__loading-title").waitFor();
    expect(await detail.locator("h1, [data-templates-confirm]").count()).toBe(0);
  });

  it("never carries a release into a cold link, another package or another version", async () => {
    const path = "templates/packages/%40openclaw%2Fworkflow-operator";
    const { page, gateway } = await fixture(
      undefined,
      undefined,
      undefined,
      "detail",
      "light",
      false,
      undefined,
      path + "?version=1.2.0",
    );
    const detail = page.locator(".plugin-catalog-detail");
    const cold = detail.locator(".plugin-catalog-detail__loading-title");
    const noPreview = async () => {
      await cold.waitFor();
      expect(await detail.locator("h1, [data-templates-confirm]").count()).toBe(0);
    };
    await gateway.waitForRequest(detailMethod, { match: workflowRelease });
    await noPreview();
    expect(await gateway.getRequests("templates.catalog.search")).toHaveLength(0);
    await gateway.resolveDeferred(detailMethod);
    await detail.getByRole("link", { name: "Templates", exact: true }).click();
    await gateway.deferNext(detailMethod);
    await page.locator("[data-templates-entry] .agents-home__template-card-link").first().click();
    await detail.getByRole("heading", { name: workflowOperator.displayName }).waitFor();
    await gateway.rejectDeferred(detailMethod, {
      code: "UNAVAILABLE",
      message: "This release is no longer available.",
    });
    await detail.getByRole("alert").getByText("This release is no longer available.").waitFor();
    expect(await detail.getByRole("button", { name: "Add", exact: true }).isDisabled()).toBe(true);
    await capture(page, "warm-release-unavailable", detail.getByRole("alert"));
    for (const target of [
      { packageName: workflowOperator.packageName, version: "0.8.0" },
      { packageName: "@maker/release-scout", version: "1.2.0" },
    ]) {
      await gateway.deferNext(detailMethod);
      await evaluateControlUiContext(
        page,
        (app, source) =>
          app.navigate("templates", {
            pathname: "/templates/packages/" + encodeURIComponent(source.packageName),
            search: "?version=" + source.version,
          }),
        target,
      );
      await gateway.waitForRequest(detailMethod, { match: target });
      await noPreview();
    }
  });
});
